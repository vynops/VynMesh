import { GetObjectCommand, GetObjectTaggingCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import snowflake from "snowflake-sdk";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { IngestedRecord } from "./connectors.ts";
import { CONNECTOR_LIMITS, ConnectorError, enforceRecordLimit, fetchWithTimeout, httpError, limitedQuery } from "./connector-limits.ts";
import { isSupportedFile, parseFileBuffer, recordFromObject, recordsFromJson } from "./document-parsers.ts";

export type ConnectorKind = "file" | "sqlite" | "postgres" | "s3" | "rest" | "sharepoint" | "onedrive" | "snowflake" | "json" | "document";
export type ConnectorConfig = {
  filePath?: string;
  connectionString?: string;
  query?: string;
  /** Column whose value identifies a row across syncs (stable record ids). */
  keyColumn?: string;
  /** Monotonic column (e.g. updated_at) used for incremental Postgres reads. */
  cursorColumn?: string;
  region?: string;
  bucket?: string;
  prefix?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  itemsPath?: string;
  /** Dot path in the JSON response holding the next page URL; falls back to the Link header. */
  nextUrlPath?: string;
  accessToken?: string;
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  driveId?: string;
  folderId?: string;
  account?: string;
  username?: string;
  password?: string;
  warehouse?: string;
  database?: string;
  schema?: string;
  role?: string;
  /** "true" copies SharePoint/OneDrive item permissions onto records. */
  syncPermissions?: string;
  /** S3 object tag holding allowed emails (comma/space separated, `*` for everyone). */
  aclTagKey?: string;
};

export async function readFileSource(filePath: string): Promise<IngestedRecord[]> {
  const root = path.resolve(process.cwd(), "data", "sources");
  const resolved = path.resolve(root, filePath);
  if (!resolved.startsWith(root + path.sep)) throw new ConnectorError("Uploaded file must stay inside the sources root.", false);
  return enforceRecordLimit(await parseFileBuffer(path.basename(resolved), await readFile(resolved)));
}

type S3Like = { send(command: unknown): Promise<unknown> };

export async function readS3Source(config: ConnectorConfig, client: S3Like = createS3Client(config)): Promise<IngestedRecord[]> {
  if (!config.bucket) throw new ConnectorError("S3 source requires a bucket.", false);
  const records: IngestedRecord[] = [];
  let continuationToken: string | undefined;
  let pages = 0;
  do {
    if (++pages > CONNECTOR_LIMITS.maxPages) throw new ConnectorError(`S3 listing exceeded ${CONNECTOR_LIMITS.maxPages} pages. Narrow the prefix.`, false);
    const listed = await client.send(new ListObjectsV2Command({ Bucket: config.bucket, Prefix: config.prefix, ContinuationToken: continuationToken })) as { Contents?: Array<{ Key?: string; Size?: number }>; IsTruncated?: boolean; NextContinuationToken?: string };
    for (const object of listed.Contents ?? []) {
      if (!object.Key || object.Key.endsWith("/") || !isSupportedFile(object.Key)) continue;
      if ((object.Size ?? 0) > CONNECTOR_LIMITS.maxObjectBytes) continue;
      const response = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: object.Key })) as { Body?: { transformToByteArray(): Promise<Uint8Array> } };
      const bytes = await response.Body?.transformToByteArray();
      if (!bytes || bytes.byteLength === 0) continue;
      const principals = config.aclTagKey ? await s3Principals(client, config.bucket, object.Key, config.aclTagKey) : undefined;
      records.push(...withPrincipals(scopeRecords(object.Key, await parseFileBuffer(object.Key, Buffer.from(bytes))), principals));
      enforceRecordLimit(records);
    }
    continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (continuationToken);
  return records;
}

async function s3Principals(client: S3Like, bucket: string, key: string, tagKey: string) {
  const tagging = await client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key })) as { TagSet?: Array<{ Key?: string; Value?: string }> };
  const value = tagging.TagSet?.find((tag) => tag.Key === tagKey)?.Value;
  return value === undefined ? undefined : value.split(/[\s,;]+/).filter(Boolean);
}

function withPrincipals(records: IngestedRecord[], principals: string[] | undefined) {
  return principals ? records.map((record) => ({ ...record, allowedPrincipals: principals })) : records;
}

type GraphIdentity = { email?: string; userPrincipalName?: string; loginName?: string; displayName?: string };
type GraphPermission = { link?: { scope?: string }; grantedToV2?: Record<string, GraphIdentity | undefined>; grantedToIdentitiesV2?: Array<Record<string, GraphIdentity | undefined>>; grantedTo?: Record<string, GraphIdentity | undefined> };

/** Maps Graph permissions to principals: user emails, `group:<email>` for groups, and `*` for organisation-wide or anonymous links. */
export function graphPermissionPrincipals(permissions: GraphPermission[]) {
  const principals = new Set<string>();
  const addIdentity = (identities: Record<string, GraphIdentity | undefined> | undefined) => {
    for (const [type, identity] of Object.entries(identities ?? {})) {
      const email = identity?.email ?? identity?.userPrincipalName;
      if (!email || !email.includes("@")) continue;
      principals.add(/group/i.test(type) ? `group:${email.toLowerCase()}` : email.toLowerCase());
    }
  };
  for (const permission of permissions) {
    if (permission.link?.scope === "organization" || permission.link?.scope === "anonymous") principals.add("*");
    addIdentity(permission.grantedToV2 ?? permission.grantedTo);
    for (const identities of permission.grantedToIdentitiesV2 ?? []) addIdentity(identities);
  }
  return [...principals];
}

async function graphItemPrincipals(drive: string, itemId: string, headers: Record<string, string>, label: string) {
  const permissions: GraphPermission[] = [];
  let url: string | undefined = `${drive}/items/${encodeURIComponent(itemId)}/permissions`;
  for (let page = 0; url && page < 20; page++) {
    const response = await fetchWithTimeout(url, { headers });
    if (!response.ok) throw httpError(`${label} permissions`, response.status);
    const body = await response.json() as { value?: GraphPermission[]; "@odata.nextLink"?: string };
    permissions.push(...(body.value ?? []));
    url = body["@odata.nextLink"];
  }
  return graphPermissionPrincipals(permissions);
}

function createS3Client(config: ConnectorConfig) {
  return new S3Client({ region: config.region ?? "us-east-1", endpoint: config.endpoint, forcePathStyle: Boolean(config.endpoint), requestHandler: { requestTimeout: CONNECTOR_LIMITS.requestTimeoutMs, connectionTimeout: CONNECTOR_LIMITS.requestTimeoutMs }, credentials: config.accessKeyId && config.secretAccessKey ? { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey } : undefined });
}

export async function readRestSource(config: ConnectorConfig): Promise<IngestedRecord[]> {
  if (!config.url) throw new ConnectorError("REST source requires a URL.", false);
  const items: unknown[] = [];
  const seen = new Set<string>();
  let url: string | undefined = config.url;
  while (url) {
    if (seen.has(url)) break;
    seen.add(url);
    if (seen.size > CONNECTOR_LIMITS.maxPages) throw new ConnectorError(`REST source exceeded ${CONNECTOR_LIMITS.maxPages} pages.`, false);
    const response = await fetchWithTimeout(url, { method: config.method ?? "GET", headers: { Accept: "application/json", ...config.headers } });
    if (!response.ok) throw httpError("REST source", response.status);
    let payload: unknown;
    try { payload = await response.json(); } catch { throw new ConnectorError("REST source did not return valid JSON.", false); }
    const selected = config.itemsPath ? getPath(payload, config.itemsPath) : payload;
    if (config.itemsPath && selected === undefined) throw new ConnectorError(`REST response has no value at "${config.itemsPath}".`, false);
    items.push(...(Array.isArray(selected) ? selected : [selected]));
    enforceRecordLimit(items);
    const next = config.nextUrlPath ? getPath(payload, config.nextUrlPath) : linkNext(response.headers.get("link"));
    url = typeof next === "string" && next ? new URL(next, url).toString() : undefined;
  }
  return recordsFromJson(items);
}

type GraphItem = { id: string; name: string; size?: number; file?: unknown; folder?: unknown; "@microsoft.graph.downloadUrl"?: string };

export async function readMicrosoftSource(config: ConnectorConfig, provider: "sharepoint" | "onedrive"): Promise<IngestedRecord[]> {
  if (provider === "onedrive" && !config.driveId) throw new ConnectorError("OneDrive source requires a drive id.", false);
  const token = config.accessToken ?? await getMicrosoftToken(config);
  const drive = provider === "sharepoint" ? `https://graph.microsoft.com/v1.0/sites/${encodeURIComponent(config.endpoint ?? "root")}/drive` : `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(config.driveId!)}`;
  const label = provider === "sharepoint" ? "SharePoint" : "OneDrive";
  const headers = { Authorization: `Bearer ${token}` };
  const records: IngestedRecord[] = [];
  const queue: Array<{ url: string; prefix: string; depth: number }> = [{ url: `${drive}/${config.folderId ? `items/${encodeURIComponent(config.folderId)}` : "root"}/children`, prefix: "", depth: 0 }];
  let pages = 0;
  while (queue.length > 0) {
    const folder = queue.shift()!;
    let url: string | undefined = folder.url;
    while (url) {
      if (++pages > CONNECTOR_LIMITS.maxPages) throw new ConnectorError(`${label} listing exceeded ${CONNECTOR_LIMITS.maxPages} pages.`, false);
      const response = await fetchWithTimeout(url, { headers });
      if (!response.ok) throw httpError(label, response.status);
      const listing = await response.json() as { value?: GraphItem[]; "@odata.nextLink"?: string };
      for (const item of listing.value ?? []) {
        const itemPath = `${folder.prefix}${item.name}`;
        if (item.folder && folder.depth < CONNECTOR_LIMITS.maxFolderDepth) { queue.push({ url: `${drive}/items/${encodeURIComponent(item.id)}/children`, prefix: `${itemPath}/`, depth: folder.depth + 1 }); continue; }
        if (!item.file || !item["@microsoft.graph.downloadUrl"] || !isSupportedFile(item.name) || (item.size ?? 0) > CONNECTOR_LIMITS.maxObjectBytes) continue;
        const fileResponse = await fetchWithTimeout(item["@microsoft.graph.downloadUrl"]);
        if (!fileResponse.ok) throw httpError(`${label} download of ${item.name}`, fileResponse.status);
        const principals = config.syncPermissions === "true" ? await graphItemPrincipals(drive, item.id, headers, label) : undefined;
        records.push(...withPrincipals(scopeRecords(itemPath, await parseFileBuffer(item.name, Buffer.from(await fileResponse.arrayBuffer()))), principals));
        enforceRecordLimit(records);
      }
      url = listing["@odata.nextLink"];
    }
  }
  return records;
}

export async function readSnowflakeSource(config: ConnectorConfig): Promise<IngestedRecord[]> {
  if (!config.account || !config.username || !config.password || !config.query) throw new ConnectorError("Snowflake source requires account, username, password, and query.", false);
  const sqlText = limitedQuery(config.query);
  const connection = snowflake.createConnection({ account: config.account, username: config.username, password: config.password, warehouse: config.warehouse, database: config.database, schema: config.schema, role: config.role, timeout: CONNECTOR_LIMITS.requestTimeoutMs });
  await new Promise<void>((resolve, reject) => connection.connect((error) => error ? reject(new ConnectorError(`Snowflake connection failed: ${error.message}`)) : resolve()));
  const run = (text: string) => new Promise<Record<string, unknown>[]>((resolve, reject) => connection.execute({ sqlText: text, complete: (error, _statement, rows) => error ? reject(new ConnectorError(`Snowflake query failed: ${error.message}`, false)) : resolve((rows ?? []) as Record<string, unknown>[]) }));
  try {
    await run(`alter session set STATEMENT_TIMEOUT_IN_SECONDS = ${Math.max(1, Math.round(CONNECTOR_LIMITS.queryTimeoutMs / 1000))}`);
    const rows = enforceRecordLimit(await run(sqlText));
    return rows.map((row, index) => {
      const key = config.keyColumn ? row[config.keyColumn] : undefined;
      return recordFromObject(row, key === undefined || key === null ? `row/${index + 1}` : `key/${String(key)}`, key === undefined || key === null ? `Snowflake row ${index + 1}` : `Snowflake row ${key}`, "structured");
    });
  } finally {
    connection.destroy(() => undefined);
  }
}

/** Prefixes record locators with the object path so records from different files never collide. */
function scopeRecords(objectPath: string, records: IngestedRecord[]) {
  const base = path.basename(objectPath);
  return records.map((record) => ({ ...record, sourceLocator: record.sourceLocator.startsWith(base) ? `${objectPath}${record.sourceLocator.slice(base.length)}` : `${objectPath}#${record.sourceLocator}` }));
}

function linkNext(header: string | null) { return header?.split(",").map((part) => /<([^>]+)>\s*;\s*rel="?next"?/i.exec(part)?.[1]).find(Boolean); }
function getPath(value: unknown, pathValue: string) { return pathValue.split(".").reduce<unknown>((current, part) => current && typeof current === "object" ? (current as Record<string, unknown>)[part] : undefined, value); }
async function getMicrosoftToken(config: ConnectorConfig) {
  if (!config.tenantId || !config.clientId || !config.clientSecret) throw new ConnectorError("Microsoft source requires tenant, client, and secret configuration.", false);
  const response = await fetchWithTimeout(`https://login.microsoftonline.com/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }) });
  if (!response.ok) throw httpError("Microsoft sign-in", response.status);
  return (await response.json() as { access_token: string }).access_token;
}
