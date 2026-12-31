import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import type { Db, Params, Row } from "./types.ts";

// 64-bit integers and numerics come back as JS numbers, matching better-sqlite3 (values stay below 2^53 here).
pg.types.setTypeParser(20, (value) => Number(value));
pg.types.setTypeParser(1700, (value) => Number(value));

type Translated = { text: string; names: string[] | null; positional: number; aliases: Map<string, string> };
const cache = new Map<string, Translated>();

/** Rewrites `?` / `@name` placeholders to `$n`, skipping string literals, quoted identifiers and comments. */
export function translatePlaceholders(sql: string): Translated {
  const hit = cache.get(sql);
  if (hit) return hit;
  let text = "";
  let positional = 0;
  const names: string[] = [];
  for (let index = 0; index < sql.length; index++) {
    const char = sql[index];
    if (char === "'" || char === '"') {
      const end = closing(sql, index, char);
      text += sql.slice(index, end + 1);
      index = end;
    } else if (char === "-" && sql[index + 1] === "-") {
      const end = sql.indexOf("\n", index);
      text += sql.slice(index, end === -1 ? sql.length : end);
      index = end === -1 ? sql.length : end - 1;
    } else if (char === "?") {
      text += `$${++positional}`;
    } else if (char === "@" && /[A-Za-z_]/.test(sql[index + 1] ?? "")) {
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(index + 1))![0];
      let position = names.indexOf(name);
      if (position === -1) { names.push(name); position = names.length - 1; }
      text += `$${position + 1}`;
      index += name.length;
    } else {
      text += char;
    }
  }
  // PostgreSQL folds unquoted aliases to lower case; remember camelCase ones so rows keep the names callers expect.
  const aliases = new Map<string, string>();
  for (const match of sql.matchAll(/\bas\s+([A-Za-z_][A-Za-z0-9_]*)/gi)) if (/[A-Z]/.test(match[1])) aliases.set(match[1].toLowerCase(), match[1]);
  const translated = { text, names: names.length ? names : null, positional, aliases };
  if (cache.size > 2000) cache.clear();
  cache.set(sql, translated);
  return translated;
}

function closing(sql: string, start: number, quote: string) {
  for (let index = start + 1; index < sql.length; index++) {
    if (sql[index] !== quote) continue;
    if (sql[index + 1] === quote) { index++; continue; }
    return index;
  }
  return sql.length - 1;
}

function values(translated: Translated, params?: Params): unknown[] {
  if (!params) return [];
  if (translated.names) {
    const source = (Array.isArray(params) ? params[0] : params) as Record<string, unknown>;
    return translated.names.map((name) => source[name] ?? null);
  }
  return (Array.isArray(params) ? params : [params]).map((value) => value === undefined ? null : value);
}

type Queryable = { query(text: string, values?: unknown[]): Promise<pg.QueryResult> };

export class PostgresDb implements Db {
  readonly dialect = "postgres" as const;
  readonly pool: pg.Pool;
  private readonly context = new AsyncLocalStorage<pg.PoolClient>();

  constructor(config: pg.PoolConfig) {
    this.pool = new pg.Pool({ max: Number(process.env.VYNMESH_DATABASE_POOL ?? 10), ...config });
  }

  private target(): Queryable { return this.context.getStore() ?? this.pool; }

  private async query(sql: string, params?: Params) {
    const translated = translatePlaceholders(sql);
    const result = await this.target().query(translated.text, values(translated, params));
    if (translated.aliases.size && result.rows.length) {
      for (const row of result.rows as Row[]) {
        for (const [lower, original] of translated.aliases) {
          if (lower in row && !(original in row)) { row[original] = row[lower]; delete row[lower]; }
        }
      }
    }
    return result;
  }

  async all<T = Row>(sql: string, params?: Params) { return (await this.query(sql, params)).rows as T[]; }
  async get<T = Row>(sql: string, params?: Params) { return (await this.query(sql, params)).rows[0] as T | undefined; }
  async run(sql: string, params?: Params) { return { changes: (await this.query(sql, params)).rowCount ?? 0 }; }
  async exec(sql: string) { await this.target().query(sql); }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.context.getStore()) return work();
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      try {
        const result = await this.context.run(client, work);
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback").catch(() => undefined);
        throw error;
      }
    } finally {
      client.release();
    }
  }

  async close() { await this.pool.end(); }
}
