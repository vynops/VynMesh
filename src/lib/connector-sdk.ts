import { readFileSource, readMicrosoftSource, readRestSource, readS3Source, readSnowflakeSource, type ConnectorKind } from "./connector-adapters.ts";
import { ConnectorError } from "./connector-limits.ts";
import { readDocumentSource, readJsonSource, readPostgresSource, readSqliteSource, type IngestedRecord, type SourceRead } from "./connectors.ts";

/** What every connector receives: the source locator, its decrypted settings and the last incremental cursor. */
export type ConnectorContext = { locator: string; config: Record<string, string>; cursor?: string };

/**
 * A connector turns an external system into IngestedRecords. The platform handles everything else:
 * scheduling, retries (throw ConnectorError(message, retryable)), masking, PII redaction, chunking,
 * embeddings, record ACLs (set `allowedPrincipals`), lake snapshots and change detection.
 */
export type ConnectorDefinition = {
  kind: string;
  label: string;
  category: "files" | "database" | "warehouse" | "cloud-storage" | "saas" | "api";
  /** Settings that must be present; checked before read() is called. */
  requiredConfig: string[];
  optionalConfig?: string[];
  /** When set, an empty value for this setting is filled from the source locator. */
  locatorConfigKey?: string;
  /** True when read() honours ctx.cursor and returns { complete: false, cursor } for changed-rows-only syncs. */
  incremental: boolean;
  /** True when records carry allowedPrincipals copied from the source system. */
  permissionAware: boolean;
  read(ctx: ConnectorContext): Promise<SourceRead>;
};

const registry = new Map<string, ConnectorDefinition>();

export function registerConnector(definition: ConnectorDefinition) {
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(definition.kind)) throw new Error(`Invalid connector kind: ${definition.kind}`);
  if (registry.has(definition.kind)) throw new Error(`Connector already registered: ${definition.kind}`);
  registry.set(definition.kind, definition);
}

export function getConnector(kind: string) { return registry.get(kind); }
export function listConnectors() { return [...registry.values()].map((connector) => ({ kind: connector.kind, label: connector.label, category: connector.category, requiredConfig: connector.requiredConfig, optionalConfig: connector.optionalConfig ?? [], locatorConfigKey: connector.locatorConfigKey, incremental: connector.incremental, permissionAware: connector.permissionAware })); }

/** Resolves settings, validates them and runs the connector. */
export async function readWithConnector(kind: string, ctx: ConnectorContext): Promise<SourceRead> {
  const connector = registry.get(kind);
  if (!connector) throw new ConnectorError(`Unsupported source kind: ${kind}`, false);
  const config = { ...ctx.config };
  if (connector.locatorConfigKey && !config[connector.locatorConfigKey] && ctx.locator) config[connector.locatorConfigKey] = ctx.locator;
  const missing = connector.requiredConfig.filter((key) => !config[key]?.trim());
  if (missing.length) throw new ConnectorError(`This ${connector.label} source is missing required settings: ${missing.join(", ")}.`, false);
  return connector.read({ ...ctx, config });
}

const full = (records: IngestedRecord[]): SourceRead => ({ records, complete: true });

const builtIn: ConnectorDefinition[] = [
  { kind: "file", label: "Uploaded file", category: "files", requiredConfig: [], incremental: false, permissionAware: false, read: async (ctx) => full(await readFileSource(ctx.locator)) },
  { kind: "document", label: "Documents folder", category: "files", requiredConfig: [], incremental: false, permissionAware: false, read: async (ctx) => full(await readDocumentSource(ctx.locator)) },
  { kind: "json", label: "Events file", category: "files", requiredConfig: [], incremental: false, permissionAware: false, read: async (ctx) => full(await readJsonSource(ctx.locator)) },
  { kind: "sqlite", label: "SQLite database", category: "database", requiredConfig: [], incremental: false, permissionAware: false, read: async (ctx) => full(await readSqliteSource(ctx.locator)) },
  { kind: "postgres", label: "PostgreSQL", category: "database", requiredConfig: ["connectionString", "query"], optionalConfig: ["keyColumn", "cursorColumn"], incremental: true, permissionAware: false, read: (ctx) => readPostgresSource(ctx.config.connectionString, ctx.config.query, { keyColumn: ctx.config.keyColumn || undefined, cursorColumn: ctx.config.cursorColumn || undefined, lastCursor: ctx.cursor }) },
  { kind: "snowflake", label: "Snowflake", category: "warehouse", requiredConfig: ["account", "username", "password", "query"], optionalConfig: ["warehouse", "database", "schema", "role", "keyColumn"], incremental: false, permissionAware: false, read: async (ctx) => full(await readSnowflakeSource(ctx.config)) },
  { kind: "s3", label: "Amazon S3", category: "cloud-storage", requiredConfig: ["bucket"], optionalConfig: ["prefix", "region", "endpoint", "accessKeyId", "secretAccessKey", "aclTagKey"], locatorConfigKey: "bucket", incremental: false, permissionAware: true, read: async (ctx) => full(await readS3Source(ctx.config)) },
  { kind: "rest", label: "REST API", category: "api", requiredConfig: ["url"], optionalConfig: ["method", "headers", "itemsPath", "nextUrlPath"], locatorConfigKey: "url", incremental: false, permissionAware: false, read: async (ctx) => full(await readRestSource(ctx.config)) },
  { kind: "sharepoint", label: "SharePoint", category: "saas", requiredConfig: [], optionalConfig: ["endpoint", "accessToken", "tenantId", "clientId", "clientSecret", "driveId", "folderId", "syncPermissions"], locatorConfigKey: "endpoint", incremental: false, permissionAware: true, read: async (ctx) => full(await readMicrosoftSource(ctx.config, "sharepoint")) },
  { kind: "onedrive", label: "OneDrive", category: "saas", requiredConfig: [], optionalConfig: ["endpoint", "accessToken", "tenantId", "clientId", "clientSecret", "driveId", "folderId", "syncPermissions"], incremental: false, permissionAware: true, read: async (ctx) => full(await readMicrosoftSource(ctx.config, "onedrive")) },
];
for (const connector of builtIn) registerConnector(connector);

/** Compile-time check that every ConnectorKind the UI offers has a built-in connector. */
export const BUILT_IN_KINDS: readonly ConnectorKind[] = ["file", "document", "json", "sqlite", "postgres", "snowflake", "s3", "rest", "sharepoint", "onedrive"];
