# Even G2 Agent

A Cloudflare Worker that connects Even Realities G2's Even AI to Grok on the xAI API (model `grok-4.7`) and to Grok Bot. Write-up: https://y16ra.dev/blog/2026/even-g2-grok-agent/

Even Realities G2 の Even AI に登録する、OpenAI 互換の Cloudflare Worker です。メガネに話しかけると、この Worker が短い日本語で答えます。発話が委任の合図なら Grok Bot の webhook に渡し、あとから「結果は？」と聞くと、Bot が書き戻した結果を返します。

画面は 576×288 のモノクロで、実測ではおよそ 400〜500 文字で描画が止まります。日本語の字形がどこまで出るかは未確認なので、返答は 200 文字以内のプレーンな文章に揃えます。

## エンドポイント

| メソッド | パス | 認証 | 役割 |
| --- | --- | --- | --- |
| `GET` | `/health` | なし | 生存確認 |
| `GET` | `/v1/models` | `EVEN_AGENT_TOKEN` | モデル一覧。Even アプリの死活確認がここを叩く |
| `GET` | `/v1/models/:id` | `EVEN_AGENT_TOKEN` | そのモデル。id が `UPSTREAM_MODEL` と違うときは 404 |
| `GET` | `/v1/chat/completions` | `EVEN_AGENT_TOKEN` | 死活確認。上流は呼ばず、短い JSON を返す |
| `POST` | `/v1/chat/completions` | `EVEN_AGENT_TOKEN` | Even AI が呼ぶ本体 |
| `POST` | `/chat/completions` | `EVEN_AGENT_TOKEN` | 上と同じ。`GET` も死活確認 |
| `POST` | `/results` | `RESULTS_TOKEN` | Grok Bot が結果を書き戻す |

Even アプリは、Agent Configuration に入れた URL をそのまま POST します。パスは足しません。登録する URL は `https://<worker>.workers.dev/v1/chat/completions` のように、パスまで含めてください。

## 必要なシークレットと変数

シークレット（`wrangler secret` または `.dev.vars`。リポジトリには置かない）:

| 名前 | 用途 |
| --- | --- |
| `EVEN_AGENT_TOKEN` | Even AI の Agent Configuration に入れる Bearer トークン |
| `RESULTS_TOKEN` | Grok Bot が `POST /results` するときの別トークン |
| `UPSTREAM_API_KEY` | 上流 LLM の API キー（xAI または OpenAI） |
| `GROK_WEBHOOK_KEY` | Grok Bot webhook に付ける Bearer トークン |
| `GROK_WEBHOOK_URL` | Grok Bot の webhook URL。例: `https://api2.cursor.sh/automations/webhook/<your-id>` |

変数（`wrangler.jsonc` の `vars`）:

| 名前 | 初期値 | 用途 |
| --- | --- | --- |
| `UPSTREAM_BASE_URL` | `https://api.x.ai/v1` | OpenAI 互換 API のベース URL。末尾が `/chat/completions` でもよい |
| `UPSTREAM_MODEL` | `grok-4.7` | 上流に渡すモデル名。アカウントで有効なものに変える |
| `DELEGATE_TRIGGERS` | 下記 | `\|` 区切り。発話がこれを含むと委任する |
| `DELEGATE_BOT_WORDS` | 下記 | `\|` 区切り。依頼語と両方あると、語順を問わず委任する |
| `DELEGATE_REQUEST_WORDS` | 下記 | `\|` 区切り。ボット語と両方あると、語順を問わず委任する |
| `RESULT_TRIGGERS` | 下記 | `\|` 区切り。発話がこれで始まると保存済みの結果を返す |
| `MAX_REPLY_CHARS` | `200` | メガネに返す文字数の上限（40〜400） |

委任の部分一致: `ボットに` / `Botに` / `ボット依頼` / `グロックボット` / `Grok Bot` / `GrokBot` / `Grokに頼` / `グロックに頼` / `Grokにお願い` / `グロックにお願い`

ボット語: `ボット` / `ぼっと` / `bot` / `グロック` / `ぐろっく` / `grok`

依頼語: `頼` / `たの` / `依頼` / `お願い` / `おねがい` / `やって` / `して` / `調べて` / `登録`

音声認識のゆれに合わせ、次のどちらかで委任します。フレーズの部分一致か、正規化（NFKC、空白除去、大文字小文字を無視）した発話がボット語と依頼語を両方含むこと。語順は問いません。「ぐろっくで明日の予定調べて」は委任です。「今日の天気は？」と「ボットって何？」は委任しません。部分一致の直後が「ない」「ません」「しない」のときは、その一致だけを無視します。

結果フレーズで始まる発話は、委任語が含まれていても結果照会です。結果の初期フレーズ: `結果は` / `さっきのどうなった` / `さっきの結果` / `依頼の結果` / `進捗は` / `結果を教えて` / `結果教えて`。「今日の天気の結果は？」のように結果フレーズで始まらない質問は上流へ行きます。

KV:

| バインディング | 用途 |
| --- | --- |
| `RESULTS` | 書き戻された結果を新しい順に最大 8 件 |

## セットアップ

Node.js 20 以降と、npm で入る Wrangler を使います。

```bash
npm install
npx wrangler login
```

このリポジトリの `wrangler.jsonc` には、本番 Worker `even-g2-agent` の KV 名前空間 id が入っています。フォークして自分のアカウントへデプロイするときは、その id を自分の名前空間に差し替えてください。名前空間が無ければ次のコマンドで作り、表示された id を `kv_namespaces` の `id` に入れます。

```bash
npx wrangler kv namespace create RESULTS
```

ローカル開発用のシークレットを作ります。`.dev.vars` は git に入りません。`GROK_WEBHOOK_URL` もここに置きます。公開用の例は `https://api2.cursor.sh/automations/webhook/<your-id>` です。

```bash
cp .dev.vars.example .dev.vars
```

モデルと委任の語は `wrangler.jsonc` の `vars` です。webhook の URL はシークレットなので、`vars` には書きません。

ローカルで動かす:

```bash
npx wrangler dev
```

`wrangler dev` の KV はローカルシミュレーションです。本番の名前空間は読み書きしません。

型をやり直すとき:

```bash
npm run cf-typegen
npm run typecheck
npm test
```

## デプロイ

`secrets.required` があるため、初回デプロイはシークレットファイルを一緒に渡します。`.dev.vars` の中身がそのまま Worker のシークレットになります。コマンドの引数にトークンを書かないでください。

```bash
npx wrangler deploy --secrets-file .dev.vars
```

あとから 1 つだけ変えるときは `npx wrangler secret put EVEN_AGENT_TOKEN` です。このコマンドはシークレットを保存した時点で新しいバージョンをデプロイします。

デプロイ先は `https://even-g2-agent.<アカウントのサブドメイン>.workers.dev` です。

## Even AI への登録

EvenHub の開発者アカウントが必要です。メニューが出ないときは、Even の案内に従って EvenHub に参加してください。

1. Even アプリで **Settings → Even AI → Agent Configuration → Add agent**
2. 名前は任意（例: `Grok`）
3. URL は Worker のフルパス。例: `https://even-g2-agent.<subdomain>.workers.dev/v1/chat/completions`
4. Token は `EVEN_AGENT_TOKEN` と同じ値
5. 保存したあと、一覧でそのエージェントをタップして選択する。保存しただけでは切り替わらない

アプリは設定した URL へ、発話ごとに 1 回 POST します。認証ヘッダは `Authorization: Bearer <token>` です。

## curl 例

変数は自分の値に置き換えてください。

```bash
WORKER=https://even-g2-agent.<subdomain>.workers.dev
```

健康確認:

```bash
curl -s "$WORKER/health"
```

普通の質問（上流 LLM）:

```bash
curl -s "$WORKER/v1/chat/completions" \
  -H "Authorization: Bearer $EVEN_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"openclaw","messages":[{"role":"user","content":"今日の東京は雨？"}]}'
```

`/chat/completions` でも同じです。`stream: true` が付いていても、この Worker は SSE ではなく通常の JSON を返します。EvenCore は SSE を読まない、という実測に合わせています。

Grok Bot への委任:

```bash
curl -s "$WORKER/v1/chat/completions" \
  -H "Authorization: Bearer $EVEN_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"openclaw","messages":[{"role":"user","content":"Botに頼んで、明日の予定を調べて"}]}'
```

成功するとメガネには「Grok Botに頼んだよ。あとで『結果は？』と聞いてね」と出ます。同時に webhook へ次の JSON が POST されます。

```json
{
  "text": "Botに頼んで、明日の予定を調べて",
  "requestId": "req_0123456789abcdef01234567",
  "receivedAt": "2026-10-20T03:43:00.000Z"
}
```

ヘッダは `Authorization: Bearer <GROK_WEBHOOK_KEY>` と `Content-Type: application/json` です。webhook が 200 以外だと、メガネには渡せなかった旨を返します。

保存済みの結果を聞く:

```bash
curl -s "$WORKER/v1/chat/completions" \
  -H "Authorization: Bearer $EVEN_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"openclaw","messages":[{"role":"user","content":"結果は？"}]}'
```

まだ無ければ「まだ結果は来てないよ」です。2 件以上あるときは最新の本文に「ほかN件」を足します。文字数に入らないときは最新だけです。

## Grok Bot が結果を書き戻す

webhook は受理の 200 を返すだけで、本文は使いません。仕事が終わったら、受け取った `requestId` をそのまま `POST /results` に返してください。トークンは `RESULTS_TOKEN` です。`EVEN_AGENT_TOKEN` では書けません。

```bash
curl -s "$WORKER/results" \
  -H "Authorization: Bearer $RESULTS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"requestId":"req_0123456789abcdef01234567","text":"明日は10時に歯医者だよ"}'
```

成功レスポンス:

```json
{ "ok": true, "requestId": "req_0123456789abcdef01234567" }
```

`text` は 4000 文字まで保存し、メガネへ返すときに 200 文字へ切り詰めます。同じ `requestId` は上書きです。

同じ発話が 10 秒の区切りに入ると `requestId` は同じになります。webhook が二重に届いたら、同じ `requestId` は 1 件として扱ってください。Even アプリが数ミリ秒差で同じ発話を 2 回 POST するという報告があり、同一アイソレートでは実行中の応答を共有して webhook を 1 回に抑えます。アイソレートをまたぐと 2 回到達し得ます。

## リクエスト形式で分かっていること

第三者の実測（[strangenewworld の記事](https://strangenewworld.net/use-your-own-ai-agent-as-the-assistant-on-your-even-realities-glasses/) と [even-g2-agent-adapter](https://github.com/kucau0901/even-g2-agent-adapter)）では、EvenCore/1.0 は次を送ります。

```json
{ "model": "openclaw", "messages": [{ "role": "user", "content": "発話" }] }
```

- `User-Agent: EvenCore/1.0`
- `x-openclaw-agent-id: main`
- `stream` は付かない
- システムメッセージは付かない
- 履歴は無く、起床語を除いた最新の発話だけ
- 応答は `choices[0].message.content` だけを表示する
- クライアントは約 300 秒待つ
- 描画上限は約 400〜500 文字。それ以上は `Struggling to render more...` になる

この Worker は受信ボディを、Authorization などの秘密を除いて構造化ログに出します。デプロイ後に `npx wrangler tail` で実物の形を確認できます。

## まだ不確かなこと

- 日本語グリフの対応範囲。絵文字とマークダウンは落としていますが、隅付き括弧や一部の記号が欠ける可能性は残っています。
- 記事の片方だけが「同じリクエストが約 5ms 差で 2 回到着する」と書いています。もう一方の実測にはありません。
- `stream: true` を本番アプリが送るかは未確認です。送られても JSON を返します。SSE にはしません。
- `messages[].content` が配列になるかは未確認です。文字列と、`text` を持つパート配列の両方を読みます。
- モデル名 `openclaw` を上流へは渡しません。上流には `UPSTREAM_MODEL` を使い、応答の `model` には受け取った名前をそのまま返します。
- 結果フレーズで始まる発話は上流へ行きません。「結果は？東京の天気も」も結果の照会になります。フレーズは `RESULT_TRIGGERS` で調整してください。
