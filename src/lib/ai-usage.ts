import type { Db } from "./sql/types.ts";

export const AI_USAGE_SCHEMA = `
create table if not exists ai_usage_events (
  id integer primary key,
  workspace_id text not null references workspaces(id) on delete cascade,
  provider text not null,
  model text not null,
  prompt_tokens integer check (prompt_tokens >= 0),
  completion_tokens integer check (completion_tokens >= 0),
  total_tokens integer check (total_tokens >= 0),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
create index if not exists ai_usage_workspace_created_at on ai_usage_events (workspace_id, created_at);
`;

type TokenUsage = { promptTokens: number | null; completionTokens: number | null; totalTokens: number | null };
export type UsageTotals = {
  requests: number;
  promptTokens: number; promptReported: number;
  completionTokens: number; completionReported: number;
  totalTokens: number; totalReported: number;
};
export type AiUsageSummary = {
  today: UsageTotals;
  allTime: UsageTotals;
  last7DaysByModel: Array<{ date: string; provider: string; model: string; requests: number; totalTokens: number; totalReported: number }>;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function addTokens(...values: Array<number | null>): number | null {
  let total = 0;
  for (const value of values) {
    if (value === null) return null;
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

export function readProviderUsage(provider: string, payload: unknown): TokenUsage {
  const usage = object(object(payload)?.usage);
  if (!usage) return { promptTokens: null, completionTokens: null, totalTokens: null };
  if (provider === "anthropic") {
    const optional = (key: string) => usage[key] === undefined ? 0 : tokenCount(usage[key]);
    const promptTokens = addTokens(tokenCount(usage.input_tokens), optional("cache_creation_input_tokens"), optional("cache_read_input_tokens"));
    const completionTokens = tokenCount(usage.output_tokens);
    return { promptTokens, completionTokens, totalTokens: addTokens(promptTokens, completionTokens) };
  }
  const promptTokens = tokenCount(usage.prompt_tokens);
  const completionTokens = tokenCount(usage.completion_tokens);
  return { promptTokens, completionTokens, totalTokens: tokenCount(usage.total_tokens) ?? addTokens(promptTokens, completionTokens) };
}

export async function requestAiWithUsage(database: Db, request: {
  workspaceId: string; provider: string; model: string; endpoint: string; init: RequestInit;
}) {
  const { id } = (await database.get<{ id: number }>(
    "insert into ai_usage_events (workspace_id, provider, model) values (?, ?, ?) returning id",
    [request.workspaceId, request.provider, request.model],
  ))!;
  const response = await fetch(request.endpoint, request.init);
  if (!response.ok) return { response, payload: null, usage: null };
  const payload: unknown = await response.json();
  const usage = readProviderUsage(request.provider, payload);
  await database.run("update ai_usage_events set prompt_tokens = ?, completion_tokens = ?, total_tokens = ? where id = ?",
    [usage.promptTokens, usage.completionTokens, usage.totalTokens, id]);
  return { response, payload, usage };
}

const TOTALS_SQL = `select count(*) as requests,
  coalesce(sum(prompt_tokens), 0) as promptTokens, count(prompt_tokens) as promptReported,
  coalesce(sum(completion_tokens), 0) as completionTokens, count(completion_tokens) as completionReported,
  coalesce(sum(total_tokens), 0) as totalTokens, count(total_tokens) as totalReported
  from ai_usage_events where workspace_id = ?`;

export async function getAiUsageSummary(database: Db, workspaceId: string, now = new Date()): Promise<AiUsageSummary> {
  const midnight = (offset: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset)).toISOString();
  const today = (await database.get<UsageTotals>(`${TOTALS_SQL} and created_at >= ? and created_at < ?`, [workspaceId, midnight(0), midnight(1)]))!;
  const allTime = (await database.get<UsageTotals>(TOTALS_SQL, [workspaceId]))!;
  const last7DaysByModel = await database.all<AiUsageSummary["last7DaysByModel"][number]>(`select substr(created_at, 1, 10) as date, provider, model,
    count(*) as requests, coalesce(sum(total_tokens), 0) as totalTokens, count(total_tokens) as totalReported
    from ai_usage_events where workspace_id = ? and created_at >= ? and created_at < ?
    group by substr(created_at, 1, 10), provider, model order by date desc, lower(provider), lower(model)`, [workspaceId, midnight(-6), midnight(1)]);
  return { today, allTime, last7DaysByModel };
}
