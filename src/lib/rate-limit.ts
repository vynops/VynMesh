type Bucket = { count: number; resetAt: number };
type SqlDb = { prepare(sql: string): { get(...args: unknown[]): unknown; run(...args: unknown[]): unknown } };
export type RateLimitStore = { hit(key: string, windowMs: number, now: number): number };

const buckets = new Map<string, Bucket>();

/** Per-process fallback used before the shared store is installed (and in unit tests). */
export const memoryRateLimitStore: RateLimitStore = {
  hit(key, windowMs, now) {
    const bucket = buckets.get(key);
    if (!bucket || now > bucket.resetAt) { buckets.set(key, { count: 1, resetAt: now + windowMs }); return 1; }
    bucket.count += 1;
    return bucket.count;
  },
};

/** Fixed-window counter in the shared database, so every app instance using the same database enforces one limit. */
export function sqliteRateLimitStore(db: SqlDb): RateLimitStore {
  const upsert = db.prepare(`insert into rate_limits (key, count, reset_at) values (?, 1, ?)
    on conflict (key) do update set count = case when rate_limits.reset_at < ? then 1 else rate_limits.count + 1 end,
      reset_at = case when rate_limits.reset_at < ? then excluded.reset_at else rate_limits.reset_at end
    returning count`);
  const prune = db.prepare("delete from rate_limits where reset_at < ?");
  let lastPrune = 0;
  return {
    hit(key, windowMs, now) {
      if (now - lastPrune > 60_000) { lastPrune = now; prune.run(now); }
      return (upsert.get(key, now + windowMs, now, now) as { count: number }).count;
    },
  };
}

let store: RateLimitStore = memoryRateLimitStore;
export function setRateLimitStore(next: RateLimitStore) { store = next; }

export function checkRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
  try { return store.hit(key, windowMs, now) <= limit; }
  catch { return memoryRateLimitStore.hit(key, windowMs, now) <= limit; }
}

export function clientKey(request: Request): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}
