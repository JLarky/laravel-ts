/**
 * Ports the per-query work of `laravel-rust-database-0.1.4/src/db/query.rs`:
 *
 * - `span` (`query.rs:282-319`): the `laravel::db` operation span every statement creates. Its
 *   callsite is disabled by the logging filter's interest cache at every level — the channel
 *   layers reject operation spans outright (`logging.rs:287`, ported in
 *   `foundation/logging.ts::channelEnabled`) — so `tracing`'s macro checks the cached interest,
 *   builds a span with no id and no fields, and skips `sanitize` and `statement_target` entirely.
 *   This port pays the same: the driver→system match before the macro, the interest check, and a
 *   disabled span whose `record` does nothing.
 * - `run` / `run_query` (`query.rs:682-770`): the `QueryInfo` a query builds on every run, the
 *   before-query guards, the request's routing state, the statement's elapsed time, and the
 *   query-listener dispatch after it succeeds — all of it even when no listener is registered.
 *
 * Not ported: the cursor path (unused by the app), the lost-connection replay, and the
 * transaction begin/commit spans (boot-time only, inside the drivers' `transaction`).
 */

import { DB_TARGET, Span, createSpan, disabledSpan, spanEnabled, fail } from "../foundation/telemetry.ts";
import { beforeQuery, bindingOf, recordQuery, type Hooks, type QueryInfo, type SqlDriver } from "./diagnostics.ts";
import { statementFinished, type ConnectionLease } from "./pools.ts";
import { routingState, type RoutingState } from "./routing.ts";
import type { ExecResult, Executor, Row, Value } from "./driver.ts";

/** `query.rs::span`'s driver → OTel system name match. */
const SYSTEMS: Record<SqlDriver, string> = {
  postgresql: "postgresql",
  mariadb: "mariadb",
  mysql: "mysql",
  sqlite: "sqlite",
};

/**
 * The span of one statement (`query.rs:282`): `db_query` on `laravel::db`, with the fields the
 * macro declares and the values it records when the callsite is enabled. The interest check is
 * cached per callsite, as `tracing` caches it, so a disabled target never builds the fields.
 */
export function querySpan(driver: SqlDriver, sql: string): Span {
  const system = SYSTEMS[driver];
  if (!spanEnabled("debug", DB_TARGET, "db_query")) {
    return disabledSpan("debug", DB_TARGET, "db_query");
  }

  const span = createSpan("debug", DB_TARGET, "db_query", [
    ["otel.name", system],
    ["otel.kind", "client"],
    ["otel.status_code", undefined],
    ["db.system.name", system],
    ["db.operation.name", undefined],
    ["db.collection.name", undefined],
    ["db.query.text", undefined],
  ]);

  const text = sanitize(sql, driver);
  if (text !== undefined) span.record("db.query.text", text);
  const target = statementTarget(sql);
  if (target !== undefined) {
    span.record("db.operation.name", target.operation);
    if (target.collection !== undefined) {
      span.record("otel.name", `${target.operation} ${target.collection}`);
      span.record("db.collection.name", target.collection);
    } else {
      span.record("otel.name", target.operation);
    }
  }

  return span;
}

/** What a connection running queries provides to {@link runStatement}, as `db.rs::Entry` does. */
export interface QueryConnection {
  /** `Entry::name`: the name the connection is registered under. */
  readonly name: string;
  /** `Entry::id`: the identity a request's routing state is keyed by. */
  readonly id: number;
  /** `Entry::diagnostics`: this connection's hooks. */
  readonly hooks: Hooks;
  /** `Entry::driver::<DB>()` (`db.rs:424`): the connection's SQL dialect. */
  sqlDriver(): SqlDriver;
  /** The transaction this task's query joins (`Connection::joined`, `connection.rs:223`), or none. */
  joinedTransaction(): Executor | undefined;
  /**
   * `Source::acquire` (`query.rs:102`): the writer's lease. A read with no reader group does not
   * evaluate `uses_writer` (`connection.rs:259-263`).
   */
  lease(read: boolean, state: RoutingState | undefined): Promise<ConnectionLease>;
}

/**
 * `Query::run` over `Query::run_query` (`query.rs:682-770`): create the span, run the statement
 * inside the flow below, and fail the span when it errors (`telemetry::fail`, which without the
 * `opentelemetry` feature only records `otel.status_code`, and does nothing on a disabled span).
 */
export function runRead(connection: QueryConnection, sql: string, params: readonly Value[]): Promise<Row[]> {
  return runStatement<Row[]>(connection, sql, params, true);
}

/** [`runRead`]{@link runRead} for a write: a statement on the writer, marked modified before it runs. */
export function runWrite(connection: QueryConnection, sql: string, params: readonly Value[]): Promise<ExecResult> {
  return runStatement<ExecResult>(connection, sql, params, false);
}

async function runStatement<T extends Row[] | ExecResult>(
  connection: QueryConnection,
  sql: string,
  params: readonly Value[],
  read: boolean,
): Promise<T> {
  const span = querySpan(connection.sqlDriver(), sql);
  let outcome: T;
  try {
    outcome = await runQuery(connection, span, sql, params, read);
  } catch (error) {
    fail(span);
    throw error;
  }
  return outcome;
}

/**
 * `Query::run_query` (`query.rs:704-770`), the per-query flow in Rust's order:
 *
 * 1. `start` (`query.rs:253`): the `QueryInfo` — connection name, dialect, a copy of the SQL, one
 *    `Binding` per bound value — the transaction the query joins, and the before-query guards.
 * 2. `Source::acquire` (`query.rs:102`): the request's routing state (`Entry::routing`,
 *    `db.rs:469`), then a leased connection. The wait is not part of `elapsed`. A write marks the
 *    routing state modified before it runs (`query.rs:728-732`).
 * 3. The statement, timed by `Instant::now` (`query.rs:734-738`). The lease drops before
 *    `record_query` (`query.rs:739`, `767`), which runs every listener even when none is registered.
 *    A failed statement is not recorded.
 */
async function runQuery<T extends Row[] | ExecResult>(
  connection: QueryConnection,
  span: Span,
  sql: string,
  params: readonly Value[],
  read: boolean,
): Promise<T> {
  const transaction = connection.joinedTransaction();
  const info: QueryInfo = {
    connection: owned(connection.name),
    driver: connection.sqlDriver(),
    sql: owned(sql),
    bindings: params.map(bindingOf),
    read,
    joinedTransaction: transaction !== undefined,
    elapsed: 0,
    // `Location::caller()` is a static callsite pointer, not a formatted string (`query.rs:162`).
    location: "db::query",
  };
  beforeQuery(connection.hooks, info);

  const state = routingState(connection.id);
  const leased = transaction === undefined ? await connection.lease(read, state) : undefined;
  const executor = transaction ?? leased!.connection;
  let clean = true;
  let result: T;
  try {
    if (!read && state !== undefined) state.markModified(true);
    const started = performance.now();
    result = read
      ? ((await executor.query(sql, params)) as T)
      : ((await executor.execute(sql, params)) as T);
    info.elapsed = performance.now() - started;
  } catch (error) {
    clean = statementFinished(error);
    throw error;
  } finally {
    leased?.finish(clean);
  }

  recordQuery(connection.hooks, info);
  return result;
}

/** `String::to_owned` of the SQL and the connection name into `QueryInfo` (`query.rs:256-258`). */
function owned(text: string): string {
  return text === "" ? "" : text[0]! + text.slice(1);
}

// -------------------------------------------------------------------------------------------------
// `sanitize.rs` and the `statement_target` scanner of `query.rs:1139-1524`, ported for the span's
// enabled path. Neither runs under the benchmark's logging filter, which never records a
// `laravel::db` span, but the port keeps the whole span with its fields.
// -------------------------------------------------------------------------------------------------

/**
 * `sanitize.rs::sanitize`: `sql` with each quoted string, number, hex or binary literal, and
 * PostgreSQL dollar-quoted string replaced by `?`, and comments removed. Placeholders stay as
 * written. `undefined` when the text can't be parsed, so the span leaves the text out.
 */
export function sanitize(sql: string, driver: SqlDriver): string | undefined {
  const mysql = driver === "mysql" || driver === "mariadb";
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const char = sql[i]!;
    const rest = sql.slice(i);
    const followsWord = i > 0 && isWord(sql[i - 1]!);
    if (char === "'") {
      const end = stringEnd(sql, i, "'", mysql);
      if (end === undefined) return undefined;
      i = end;
      out += "?";
    } else if (char === '"' && mysql) {
      // MySQL quotes strings with double quotes too; elsewhere they quote identifiers.
      const end = stringEnd(sql, i, '"', true);
      if (end === undefined) return undefined;
      i = end;
      out += "?";
    } else if (char === '"' || char === "`") {
      const end = stringEnd(sql, i, char, false);
      if (end === undefined) return undefined;
      out += sql.slice(i, end);
      i = end;
    } else if (
      // A prefixed string, such as `x'ff'`, `b'01'`, `E'\n'`, or `N'name'`.
      !followsWord && /[xXbBeEnN]/.test(char) && sql[i + 1] === "'"
    ) {
      const backslashes = mysql || char === "e" || char === "E";
      const end = stringEnd(sql, i + 1, "'", backslashes);
      if (end === undefined) return undefined;
      i = end;
      out += "?";
    } else if (char === "-" && rest.startsWith("--")) {
      i += rest.indexOf("\n") === -1 ? rest.length : rest.indexOf("\n");
    } else if (char === "#" && mysql) {
      i += rest.indexOf("\n") === -1 ? rest.length : rest.indexOf("\n");
    } else if (char === "/" && rest.startsWith("/*")) {
      const close = rest.indexOf("*/", 2);
      if (close === -1) return undefined;
      i += close + 2;
      out += " ";
    } else if (char === "$" && !followsWord) {
      const digits = countWhile(rest, 1, (c) => c >= "0" && c <= "9");
      if (digits > 0) {
        out += rest.slice(0, digits + 1);
        i += 1 + digits;
        continue;
      }
      // A dollar-quoted string, such as `$$text$$` or `$tag$text$tag$`.
      const tagLength = countWhile(rest, 1, isWord);
      if (rest[1 + tagLength] !== "$") {
        out += "$";
        i += 1;
        continue;
      }
      const tag = rest.slice(0, tagLength + 2);
      const at = rest.indexOf(tag, tag.length);
      if (at === -1) return undefined;
      // The closing tag sits at `at`, so the scan resumes after it (`rest[tag.len()..].find(tag)`).
      i += at + tag.length;
      out += "?";
    } else if (char >= "0" && char <= "9" && !followsWord) {
      i += numberLength(rest);
      out += "?";
    } else if (char === "." && !followsWord && isDigit(sql[i + 1])) {
      i += numberLength(rest);
      out += "?";
    } else {
      out += char;
      i += 1;
    }
  }

  return out;
}

/** `sanitize.rs::string_end`: where the string quoted by `quote` at `start` ends. */
function stringEnd(sql: string, start: number, quote: string, backslashes: boolean): number | undefined {
  let i = start + 1;
  while (i < sql.length) {
    const char = sql[i]!;
    if (char === "\\" && backslashes) i += 2;
    else if (char === quote && sql[i + 1] === quote) i += 2;
    else if (char === quote) return i + 1;
    else i += 1;
  }
  return undefined;
}

/** `sanitize.rs::number_length`: the length of the number at the start of `text`. */
function numberLength(text: string): number {
  if (text.length > 2 && text[0] === "0" && "xXbB".includes(text[1]!)) {
    return 2 + countWhile(text, 2, isHexDigit);
  }
  let i = countWhile(text, 0, isDigit);
  if (text[i] === ".") i += 1 + countWhile(text, i + 1, isDigit);
  if (text[i] === "e" || text[i] === "E") {
    const sign = text[i + 1] === "+" || text[i + 1] === "-" ? 1 : 0;
    const digits = countWhile(text, i + 1 + sign, isDigit);
    if (digits > 0) i += 1 + sign + digits;
  }
  return i;
}

/** `sanitize.rs::is_word`, with the non-ASCII allowance a JS string gives the same characters. */
function isWord(char: string): boolean {
  return /[A-Za-z0-9_]/.test(char) || char.charCodeAt(0) > 0x7f;
}

function isDigit(char: string | undefined): char is string {
  return char !== undefined && char >= "0" && char <= "9";
}

function isHexDigit(char: string): boolean {
  return (char >= "0" && char <= "9") || (char >= "a" && char <= "f") || (char >= "A" && char <= "F");
}

function countWhile(text: string, from: number, keep: (char: string) => boolean): number {
  let count = 0;
  while (from + count < text.length && keep(text[from + count]!)) count += 1;
  return count;
}

// --- `query.rs:1139-1524`'s `statement_target` and its SQL scanner. ------------------------------

/**
 * `query.rs::statement_target`: the SQL operation and the primary target table of a statement,
 * or `undefined` for the table when the statement has no single table target.
 */
export function statementTarget(query: string): { operation: string; collection?: string } | undefined {
  const scanner = new SqlScanner(query);
  let token = scanner.next();
  while (token.kind === "lparen") token = scanner.next();
  if (token.kind !== "word" || !isAsciiAlpha(token.text)) return undefined;

  const operation = token.text.toUpperCase();
  if (operation === "WITH") {
    const cte = parseCte(scanner);
    if (cte !== undefined) return cte;
    return { operation };
  }

  return { operation, collection: parseTableForOperation(operation, scanner) };
}

/** `query.rs::parse_cte`: the operation and table a CTE's body reads or writes. */
function parseCte(scanner: SqlScanner): { operation: string; collection?: string } | undefined {
  const saved = scanner.pos;
  let token = scanner.next();
  if (token.isKeyword("RECURSIVE")) token = scanner.next();
  for (;;) {
    if (token.kind !== "word" && token.kind !== "ident") {
      scanner.pos = saved;
      return undefined;
    }
    token = scanner.next();
    if (token.kind === "lparen") {
      if (!scanner.skipBalancedParens()) {
        scanner.pos = saved;
        return undefined;
      }
      token = scanner.next();
    }
    if (!token.isKeyword("AS")) {
      scanner.pos = saved;
      return undefined;
    }
    token = scanner.next();
    if (token.isKeyword("NOT")) token = scanner.next();
    if (token.isKeyword("MATERIALIZED")) token = scanner.next();
    if (token.kind !== "lparen" || !scanner.skipBalancedParens()) {
      scanner.pos = saved;
      return undefined;
    }
    token = scanner.next();
    if (token.kind === "comma") {
      token = scanner.next();
      continue;
    }
    break;
  }
  if (token.kind !== "word" || !isAsciiAlpha(token.text)) {
    scanner.pos = saved;
    return undefined;
  }

  const operation = token.text.toUpperCase();
  return { operation, collection: parseTableForOperation(operation, scanner) };
}

/** `query.rs::parse_table_for_op`: where each operation names its table. */
function parseTableForOperation(operation: string, scanner: SqlScanner): string | undefined {
  switch (operation) {
    case "SELECT":
    case "DELETE":
      return scanner.findTableAfterFrom();
    case "INSERT":
    case "REPLACE": {
      let token = scanner.next();
      token = scanner.skipKeywords(token, ["IGNORE", "LOW_PRIORITY", "DELAYED", "HIGH_PRIORITY"]);
      if (token.isKeyword("INTO")) token = scanner.next();
      return scanner.readTable(token);
    }
    case "UPDATE": {
      let token = scanner.next();
      token = scanner.skipKeywords(token, ["LOW_PRIORITY", "IGNORE", "ONLY"]);
      return scanner.readTable(token);
    }
    case "MERGE": {
      let token = scanner.next();
      token = scanner.skipKeywords(token, ["INTO", "ONLY"]);
      return scanner.readTable(token);
    }
    case "TRUNCATE": {
      let token = scanner.next();
      token = scanner.skipKeywords(token, ["TABLE", "ONLY"]);
      return scanner.readTable(token);
    }
    case "CREATE":
    case "ALTER":
    case "DROP": {
      let token = scanner.next();
      token = scanner.skipKeywords(token, ["TEMP", "TEMPORARY", "UNLOGGED", "GLOBAL", "LOCAL"]);
      if (!token.isKeyword("TABLE")) return undefined;
      token = scanner.next();
      if (token.isKeyword("IF")) {
        token = scanner.next();
        if (token.isKeyword("NOT")) token = scanner.next();
        if (!token.isKeyword("EXISTS")) return undefined;
        token = scanner.next();
      }
      token = scanner.skipKeywords(token, ["ONLY"]);
      return scanner.readTable(token);
    }
    default:
      return undefined;
  }
}

/** `query.rs::SqlToken`. */
type SqlToken =
  | { kind: "eof" }
  | { kind: "word"; text: string }
  | { kind: "ident"; text: string }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" }
  | { kind: "semicolon" }
  | { kind: "dot" }
  | { kind: "other" };

function tokenKeyword(token: SqlToken, keyword: string): boolean {
  return token.kind === "word" && token.text.toUpperCase() === keyword;
}

interface Token {
  kind: SqlToken["kind"];
  text: string;
  isKeyword(keyword: string): boolean;
}

function makeToken(token: SqlToken): Token {
  return {
    kind: token.kind,
    text: token.kind === "word" || token.kind === "ident" ? token.text : "",
    isKeyword(keyword: string) {
      return tokenKeyword(token, keyword);
    },
  };
}

const EOF: Token = makeToken({ kind: "eof" });

/** `query.rs::SqlScanner`. */
class SqlScanner {
  private readonly src: string;
  pos = 0;

  constructor(src: string) {
    this.src = src;
  }

  /** `query.rs::find_table_after_from`: the table the statement's `from` names. */
  findTableAfterFrom(): string | undefined {
    let depth = 0;
    for (;;) {
      const token = this.next();
      switch (token.kind) {
        case "eof":
          return undefined;
        case "semicolon":
          if (depth === 0) return undefined;
          break;
        case "lparen":
          depth += 1;
          break;
        case "rparen":
          depth = Math.max(depth - 1, 0);
          break;
        case "word":
          if (depth === 0 && token.text.toUpperCase() === "FROM") {
            let next = this.next();
            if (next.isKeyword("ONLY")) next = this.next();
            const table = this.readTable(next);
            if (table === undefined) return undefined;
            if (this.next().kind === "lparen") return undefined;
            return table;
          }
          break;
      }
    }
  }

  /** `query.rs::read_table`: the (possibly dotted) name the token starts. */
  readTable(first: Token): string | undefined {
    let name: string;
    if (first.kind === "word") {
      const word = first.text;
      if (
        word === ""
        || ["LATERAL", "SELECT", "VALUES", "WHERE", "SET"].some((skip) => word.toUpperCase() === skip)
      ) {
        return undefined;
      }
      name = word;
    } else if (first.kind === "ident" && first.text !== "") {
      name = first.text;
    } else {
      return undefined;
    }

    for (;;) {
      const saved = this.pos;
      if (this.next().kind !== "dot") {
        this.pos = saved;
        return name;
      }
      const token = this.next();
      if ((token.kind === "word" || token.kind === "ident") && token.text !== "") {
        name += "." + token.text;
      } else {
        this.pos = saved;
        return name;
      }
    }
  }

  /** `query.rs::skip_keywords`: the first token that isn't a keyword or SQLite's `OR <conflict>`. */
  skipKeywords(token: Token, keywords: string[]): Token {
    let current = token;
    for (;;) {
      if (current.isKeyword("OR")) {
        // `OR <conflict>`: consume the conflict and read the token that follows it.
        this.next();
      } else if (!keywords.some((keyword) => current.isKeyword(keyword))) {
        return current;
      }
      current = this.next();
    }
  }

  /** `query.rs::skip_balanced_parens`. */
  skipBalancedParens(): boolean {
    let depth = 1;
    while (depth > 0) {
      switch (this.next().kind) {
        case "eof":
          return false;
        case "lparen":
          depth += 1;
          break;
        case "rparen":
          depth -= 1;
          break;
      }
    }
    return true;
  }

  /** `query.rs::SqlScanner::next`: the next token, skipping whitespace and comments. */
  next(): Token {
    const src = this.src;
    while (this.pos < src.length) {
      const char = src[this.pos]!;
      if (char === " " || char === "\t" || char === "\r" || char === "\n") {
        this.pos += 1;
        continue;
      }
      if (char === "-" && src[this.pos + 1] === "-") {
        this.pos += 2;
        while (this.pos < src.length && src[this.pos] !== "\n") this.pos += 1;
        continue;
      }
      if (char === "/" && src[this.pos + 1] === "*") {
        this.pos += 2;
        while (this.pos + 1 < src.length && !(src[this.pos] === "*" && src[this.pos + 1] === "/")) {
          this.pos += 1;
        }
        this.pos = this.pos + 1 < src.length ? this.pos + 2 : src.length;
        continue;
      }

      if (char === "(") {
        this.pos += 1;
        return makeToken({ kind: "lparen" });
      }
      if (char === ")") {
        this.pos += 1;
        return makeToken({ kind: "rparen" });
      }
      if (char === ".") {
        this.pos += 1;
        return makeToken({ kind: "dot" });
      }
      if (char === ",") {
        this.pos += 1;
        return makeToken({ kind: "comma" });
      }
      if (char === ";") {
        this.pos += 1;
        return makeToken({ kind: "semicolon" });
      }
      if (char === "'") {
        this.skipQuoted("'");
        return makeToken({ kind: "other" });
      }
      if (char === '"' || char === "`") {
        const ident = this.readQuoted(char);
        return ident === undefined ? makeToken({ kind: "other" }) : makeToken({ kind: "ident", text: ident });
      }
      if (char === "[") {
        const ident = this.readQuoted("]");
        return ident === undefined ? makeToken({ kind: "other" }) : makeToken({ kind: "ident", text: ident });
      }

      if (isWordStart(char)) {
        const start = this.pos;
        this.pos += 1;
        while (this.pos < src.length && isWordContinue(src[this.pos]!)) this.pos += 1;
        return makeToken({ kind: "word", text: src.slice(start, this.pos) });
      }

      this.pos += 1;
      return makeToken({ kind: "other" });
    }

    return EOF;
  }

  /** `query.rs::SqlScanner::skip_quoted`: step over a string without unescaping it. */
  private skipQuoted(close: string): void {
    const src = this.src;
    this.pos += 1;
    while (this.pos < src.length) {
      if (src[this.pos] === close) {
        this.pos += 1;
        if (src[this.pos] === close) {
          this.pos += 1;
          continue;
        }
        return;
      }
      this.pos += 1;
    }
  }

  /** `query.rs::SqlScanner::read_quoted`: a quoted identifier, with doubled quotes unescaped. */
  private readQuoted(close: string): string | undefined {
    const src = this.src;
    this.pos += 1;
    let start = this.pos;
    let out = "";
    while (this.pos < src.length) {
      if (src[this.pos] === close) {
        const end = this.pos;
        this.pos += 1;
        if (src[this.pos] === close) {
          out += src.slice(start, end) + close;
          this.pos += 1;
          start = this.pos;
          continue;
        }
        if (out === "") return src.slice(start, end);
        out += src.slice(start, end);
        return out;
      }
      this.pos += 1;
    }
    return undefined;
  }
}

/** `query.rs::is_ascii_alpha`. */
function isAsciiAlpha(text: string): boolean {
  return text !== "" && [...text].every((char) => /[A-Za-z]/.test(char));
}

/** `query.rs::is_word_start`. */
function isWordStart(char: string): boolean {
  return /[A-Za-z_]/.test(char);
}

/** `query.rs::is_word_continue`. */
function isWordContinue(char: string): boolean {
  return /[A-Za-z0-9_$]/.test(char);
}
