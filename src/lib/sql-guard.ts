/**
 * Validates model-generated SQL before it reaches a customer database.
 * Policy: one SELECT statement, reads only the `source` relation (the admin-configured table/query),
 * calls only allowlisted functions, and never touches system catalogs. Execution additionally runs
 * read-only with timeouts and row caps, so this guard is defence in depth, not the only control.
 */
export type SqlGuardResult = { ok: true; sql: string } | { ok: false; reason: string };

const MAX_SQL_LENGTH = 4000;
const MAX_RELATIONS = 3;
const SOURCE_RELATION = "source";

const FORBIDDEN_KEYWORDS = new Set(["insert", "update", "delete", "drop", "alter", "create", "attach", "detach", "pragma", "truncate", "grant", "revoke", "copy", "vacuum", "reindex", "analyze", "execute", "exec", "call", "do", "lock", "listen", "notify", "set", "reset", "begin", "commit", "rollback", "savepoint", "release", "into", "with", "recursive", "merge", "upsert", "returning", "prepare", "deallocate", "explain"]);
const FUNCTIONS = new Set(["count", "sum", "avg", "min", "max", "total", "round", "abs", "ceil", "ceiling", "floor", "coalesce", "ifnull", "nullif", "lower", "upper", "length", "char_length", "substr", "substring", "trim", "ltrim", "rtrim", "replace", "instr", "position", "concat", "cast", "date", "datetime", "time", "strftime", "julianday", "date_trunc", "date_part", "extract", "to_char", "to_date", "now", "group_concat", "string_agg", "array_agg", "row_number", "rank", "dense_rank", "percentile_cont", "median", "stddev", "variance", "greatest", "least", "iif", "typeof", "printf", "format", "split_part", "left", "right", "mod", "power", "sqrt", "exp", "ln", "log"]);
/** Keywords that may legitimately be followed by "(" without being a function call. */
const PAREN_KEYWORDS = new Set(["select", "from", "join", "in", "exists", "as", "on", "and", "or", "not", "when", "then", "else", "where", "over", "filter", "using", "union", "all", "any", "some", "between", "case", "having", "by", "distinct", "is", "like", "values", "within", "group", "partition", "except", "intersect", "end", "numeric", "decimal", "varchar", "char"]);
const CLAUSE_END = new Set(["where", "group", "order", "limit", "having", "union", "except", "intersect", "window", "offset", "fetch", "on", "using"]);

type Token = { type: "word" | "quoted" | "string" | "number" | "symbol"; value: string };

function tokenize(sql: string): Token[] | string {
  const tokens: Token[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "'") {
      let j = i + 1;
      while (j < sql.length) { if (sql[j] === "'" && sql[j + 1] === "'") j += 2; else if (sql[j] === "'") break; else j++; }
      if (j >= sql.length) return "Unterminated string literal.";
      tokens.push({ type: "string", value: sql.slice(i, j + 1) }); i = j + 1; continue;
    }
    if (ch === "\"") {
      const j = sql.indexOf("\"", i + 1);
      if (j < 0) return "Unterminated quoted identifier.";
      tokens.push({ type: "quoted", value: sql.slice(i + 1, j).toLowerCase() }); i = j + 1; continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i));
    if (word) { tokens.push({ type: "word", value: word[0].toLowerCase() }); i += word[0].length; continue; }
    const number = /^\d+(\.\d+)?/.exec(sql.slice(i));
    if (number) { tokens.push({ type: "number", value: number[0] }); i += number[0].length; continue; }
    if ("`$\\[]{}?@#:".includes(ch) && !(ch === ":" && sql[i + 1] === ":")) return `Character "${ch}" is not allowed.`;
    if (ch === ":") { tokens.push({ type: "symbol", value: "::" }); i += 2; continue; }
    tokens.push({ type: "symbol", value: ch }); i++;
  }
  return tokens;
}

export function guardSql(input: string): SqlGuardResult {
  const sql = input.trim().replace(/^```(?:sql)?\s*/i, "").replace(/\s*```$/, "").trim().replace(/;\s*$/, "");
  if (!sql) return { ok: false, reason: "Empty query." };
  if (sql.length > MAX_SQL_LENGTH) return { ok: false, reason: "Query is too long." };
  if (sql.includes(";")) return { ok: false, reason: "Only a single statement is allowed." };
  if (sql.includes("--") || sql.includes("/*")) return { ok: false, reason: "Comments are not allowed." };
  const tokens = tokenize(sql);
  if (typeof tokens === "string") return { ok: false, reason: tokens };
  if (tokens[0]?.type !== "word" || tokens[0].value !== "select") return { ok: false, reason: "Only SELECT queries are allowed." };

  const parens: Array<"func" | "group"> = [];
  let relations = 0;
  const fromDepths = new Set<number>();
  let expectRelation = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const next = tokens[index + 1];
    const depth = parens.length;
    const inFunction = parens[parens.length - 1] === "func";
    if (token.type === "word" || token.type === "quoted") {
      const name = token.value;
      if (/^(pg_|sqlite_|lo_|information_schema|mysql|sys)/.test(name)) return { ok: false, reason: `Access to system object "${name}" is not allowed.` };
      if (token.type === "word" && FORBIDDEN_KEYWORDS.has(name)) return { ok: false, reason: `Keyword "${name.toUpperCase()}" is not allowed.` };
      if (expectRelation) {
        expectRelation = false;
        if (name !== SOURCE_RELATION) return { ok: false, reason: `Queries may only read the "source" relation, not "${name}".` };
        if (++relations > MAX_RELATIONS) return { ok: false, reason: "Too many joins." };
        if (next?.type === "symbol" && next.value === ".") return { ok: false, reason: "Schema-qualified names are not allowed." };
        continue;
      }
      if (next?.type === "symbol" && next.value === "(" && token.type === "word") {
        if (!PAREN_KEYWORDS.has(name) && !FUNCTIONS.has(name)) return { ok: false, reason: `Function "${name}" is not allowed.` };
        if (FUNCTIONS.has(name)) { parens.push("func"); index++; continue; }
      }
      if (token.type === "word" && (name === "from" || name === "join") && !inFunction) { fromDepths.add(depth); expectRelation = true; continue; }
      if (token.type === "word" && CLAUSE_END.has(name)) fromDepths.delete(depth);
      continue;
    }
    if (expectRelation) {
      if (token.type === "symbol" && token.value === "(") { expectRelation = false; parens.push("group"); continue; }
      return { ok: false, reason: "Expected a relation name after FROM/JOIN." };
    }
    if (token.type === "symbol" && token.value === "(") parens.push("group");
    else if (token.type === "symbol" && token.value === ")") { if (parens.length === 0) return { ok: false, reason: "Unbalanced parentheses." }; fromDepths.delete(depth); parens.pop(); }
    else if (token.type === "symbol" && token.value === "," && fromDepths.has(depth)) expectRelation = true;
  }
  if (parens.length !== 0) return { ok: false, reason: "Unbalanced parentheses." };
  if (expectRelation) return { ok: false, reason: "Incomplete FROM clause." };
  if (relations === 0) return { ok: false, reason: "Query must read from the \"source\" relation." };
  return { ok: true, sql };
}

/** Wraps a guarded query so the database enforces the row cap and only the admin-defined relation is visible as `source`. */
export function wrapGuardedSql(sourceSql: string, guardedSql: string, rowLimit: number) {
  return `with source as (${sourceSql.trim().replace(/;\s*$/, "")}) select * from (${guardedSql}) as vynmesh_q limit ${Math.max(1, Math.floor(rowLimit))}`;
}
