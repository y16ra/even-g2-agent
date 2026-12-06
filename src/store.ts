export interface ResultsBinding {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface StoredResult {
  requestId: string;
  text: string;
  storedAt: string;
}

const INDEX_KEY = "results:index";
const MAX_STORED = 8;

function itemKey(requestId: string): string {
  return `results:item:${requestId}`;
}

function parseRecord(raw: string | null): StoredResult | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const record = value as { requestId?: unknown; text?: unknown; storedAt?: unknown };
    if (typeof record.requestId !== "string" || typeof record.text !== "string") return null;
    if (typeof record.storedAt !== "string") return null;
    return { requestId: record.requestId, text: record.text, storedAt: record.storedAt };
  } catch {
    return null;
  }
}

async function readIndex(store: ResultsBinding): Promise<string[]> {
  const raw = await store.get(INDEX_KEY);
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export async function saveResult(store: ResultsBinding, record: StoredResult): Promise<void> {
  await store.put(itemKey(record.requestId), JSON.stringify(record));
  const existing = await readIndex(store);
  const next = [record.requestId, ...existing.filter((id) => id !== record.requestId)].slice(0, MAX_STORED);
  const dropped = existing.filter((id) => !next.includes(id));
  await store.put(INDEX_KEY, JSON.stringify(next));
  await Promise.all(dropped.map((id) => store.delete(itemKey(id))));
}

export async function loadLatest(store: ResultsBinding, limit: number): Promise<StoredResult[]> {
  const ids = (await readIndex(store)).slice(0, limit);
  const records: StoredResult[] = [];
  for (const id of ids) {
    const parsed = parseRecord(await store.get(itemKey(id)));
    if (parsed) records.push(parsed);
  }
  return records;
}

export function validRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[\w.-]{1,128}$/.test(value);
}

export function validResultText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 4000;
}
