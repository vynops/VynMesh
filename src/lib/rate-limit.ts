import type { Db } from "./sql/types.ts";

type Bucket = { count: number; resetAt: number };

export type RateLimitStore = { hit(key: string, windowMs: number, now: number): number | Promise<number> };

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
const UPSERT = `insert into rate_limits (key, count, reset_at) values (?, 1, ?)
    on conflict (key) do update set count = case when rate_limits.reset_at < ? then 1 else rate_limits.count + 1 end,
      reset_at = case when rate_limits.reset_at < ? then excluded.reset_at else rate_limits.reset_at end
    returning count`;

export function sqlRateLimitStore(db: Db): RateLimitStore {
  let lastPrune = 0;
  return {
    async hit(key, windowMs, now) {
      if (now - lastPrune > 60_000) { lastPrune = now; await db.run("delete from rate_limits where reset_at < ?", [now]); }
      return (await db.get<{ count: number }>(UPSERT, [key, now + windowMs, now, now]))!.count;
    },
  };
}

let store: RateLimitStore = memoryRateLimitStore;
export function setRateLimitStore(next: RateLimitStore) { store = next; }

export async function checkRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): Promise<boolean> {
  try { return (await store.hit(key, windowMs, now)) <= limit; }
  catch { return (await memoryRateLimitStore.hit(key, windowMs, now)) <= limit; }
}

export function clientKey(request: Request): string {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}
