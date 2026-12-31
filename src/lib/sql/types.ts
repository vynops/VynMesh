export type Dialect = "sqlite" | "postgres";
/** Positional `?` values, or an object for named `@name` placeholders. */
export type Params = readonly unknown[] | Record<string, unknown>;
export type Row = Record<string, unknown>;

/**
 * Async database handle shared by the SQLite and PostgreSQL drivers. SQL uses `?` (or `@name`) placeholders and the
 * common SQL subset; dialect-specific statements branch on `dialect`. Queries made while a `transaction` callback
 * is running (in the same async context) join that transaction automatically.
 */
export interface Db {
  readonly dialect: Dialect;
  all<T = Row>(sql: string, params?: Params): Promise<T[]>;
  get<T = Row>(sql: string, params?: Params): Promise<T | undefined>;
  run(sql: string, params?: Params): Promise<{ changes: number }>;
  /** Runs one or more statements without parameters (DDL, maintenance). */
  exec(sql: string): Promise<void>;
  transaction<T>(work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
