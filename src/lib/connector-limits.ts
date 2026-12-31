export const CONNECTOR_LIMITS = {
  maxRecords: Number(process.env.VYNMESH_MAX_RECORDS_PER_SYNC ?? 50_000),
  requestTimeoutMs: Number(process.env.VYNMESH_CONNECTOR_TIMEOUT_MS ?? 30_000),
  queryTimeoutMs: Number(process.env.VYNMESH_QUERY_TIMEOUT_MS ?? 60_000),
  maxPages: 200,
  maxObjectBytes: 25 * 1024 * 1024,
  maxFolderDepth: 5,
};

export class ConnectorError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = true) { super(message); this.name = "ConnectorError"; this.retryable = retryable; }
}

export async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = CONNECTOR_LIMITS.requestTimeoutMs) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw new ConnectorError(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    throw new ConnectorError(`Could not reach ${safeHost(url)}: ${error instanceof Error ? error.message : "network error"}.`);
  }
}

export function httpError(label: string, status: number) {
  if (status === 401 || status === 403) return new ConnectorError(`${label} rejected the credentials (HTTP ${status}). Check the token or permissions.`, false);
  if (status === 404) return new ConnectorError(`${label} was not found (HTTP 404). Check the URL, bucket, site, or folder.`, false);
  if (status === 429) return new ConnectorError(`${label} is rate limiting requests (HTTP 429). Try again later.`);
  return new ConnectorError(`${label} returned HTTP ${status}.`, status >= 500);
}

/** Wraps an admin-configured read query so the database enforces the row cap. */
export function limitedQuery(query: string, limit = CONNECTOR_LIMITS.maxRecords) {
  const trimmed = query.trim().replace(/;+\s*$/, "");
  if (!trimmed) throw new ConnectorError("A query is required.", false);
  if (trimmed.includes(";")) throw new ConnectorError("Only a single SELECT statement is allowed.", false);
  if (!/^(select|with)\b/i.test(trimmed)) throw new ConnectorError("Only SELECT (or WITH … SELECT) queries are allowed.", false);
  return `select * from (${trimmed}) as vynmesh_source limit ${limit + 1}`;
}

export function enforceRecordLimit<T>(rows: T[], limit = CONNECTOR_LIMITS.maxRecords): T[] {
  if (rows.length > limit) throw new ConnectorError(`Source returned more than ${limit} records. Narrow the query/prefix or raise VYNMESH_MAX_RECORDS_PER_SYNC.`, false);
  return rows;
}

export function friendlyDatabaseError(error: unknown) {
  const code = (error as { code?: string })?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ETIMEDOUT") return new ConnectorError(`Database host is unreachable (${code}).`);
  if (code === "28P01" || code === "28000") return new ConnectorError("Database rejected the username or password.", false);
  if (code === "3D000") return new ConnectorError("Database does not exist.", false);
  if (code === "42P01") return new ConnectorError(`Query references a missing table: ${message}`, false);
  if (code === "42501") return new ConnectorError("Database user lacks permission for this query.", false);
  if (code === "25006") return new ConnectorError("Query tried to write data; sources are read-only.", false);
  if (code === "57014") return new ConnectorError("Query exceeded the statement timeout.", false);
  return error instanceof ConnectorError ? error : new ConnectorError(message);
}

export function stripBom(text: string) { return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; }

function safeHost(url: string) { try { return new URL(url).host; } catch { return "the source"; } }
