import { AsyncLocalStorage } from "node:async_hooks";
import Database from "better-sqlite3";
import type { Db, Params, Row } from "./types.ts";

const STATEMENT_CACHE = 500;

/**
 * better-sqlite3 behind the async Db interface. One connection is shared, so while a transaction is open,
 * queries from other async contexts wait for it to finish instead of slipping into it.
 */
export class SqliteDb implements Db {
  readonly dialect = "sqlite" as const;
  readonly raw: Database.Database;
  private readonly statements = new Map<string, Database.Statement>();
  private readonly context = new AsyncLocalStorage<true>();
  private active: Promise<void> | null = null;

  constructor(file: string, options: { readonly?: boolean } = {}) {
    this.raw = new Database(file, options.readonly ? { readonly: true, fileMustExist: true } : {});
    this.raw.pragma("foreign_keys = ON");
    if (options.readonly) this.raw.pragma("busy_timeout = 5000");
    else if (file !== ":memory:") { this.raw.pragma("journal_mode = WAL"); this.raw.pragma("busy_timeout = 5000"); }
  }

  private statement(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.raw.prepare(sql);
      if (this.statements.size >= STATEMENT_CACHE) this.statements.delete(this.statements.keys().next().value as string);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private async turn() {
    while (this.active && !this.context.getStore()) await this.active;
  }

  private bind(params?: Params): unknown[] {
    if (!params) return [];
    return Array.isArray(params) ? params : [params];
  }

  async all<T = Row>(sql: string, params?: Params) { await this.turn(); return this.statement(sql).all(...this.bind(params)) as T[]; }
  async get<T = Row>(sql: string, params?: Params) { await this.turn(); return this.statement(sql).get(...this.bind(params)) as T | undefined; }
  async run(sql: string, params?: Params) { await this.turn(); return { changes: this.statement(sql).run(...this.bind(params)).changes }; }
  async exec(sql: string) { await this.turn(); this.raw.exec(sql); }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.context.getStore()) return work();
    await this.turn();
    let release!: () => void;
    this.active = new Promise<void>((resolve) => { release = resolve; });
    try {
      this.raw.exec("begin immediate");
      try {
        const result = await this.context.run(true, work);
        this.raw.exec("commit");
        return result;
      } catch (error) {
        if (this.raw.inTransaction) this.raw.exec("rollback");
        throw error;
      }
    } finally {
      this.active = null;
      release();
    }
  }

  async close() { this.statements.clear(); this.raw.close(); }
}
