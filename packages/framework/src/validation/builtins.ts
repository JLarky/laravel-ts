/**
 * The built-in rules and the arguments each accepts (`builtins.rs`), parsed from the attribute
 * grammar into {@link Rule}s. Every error message is the macro's compile-time message.
 */
import { Num } from "./decimal.ts";
import { DeclarationError, Parser, type Expr } from "./dsl.ts";
import type { InputValue } from "./input.ts";
import { Rule, PasswordRule, type DatabaseRule } from "./rule.ts";
import { RegexError } from "./regex.ts";
import { Message } from "./messages.ts";
import type { Field } from "./field.ts";

export type Arguments =
  | "Bare" | "Uuid" | "Pattern" | "DateFormats" | "Count" | "Range" | "Conditional" | "Reference" | "References"
  | "Choices" | "Values" | "Schemes" | "Number" | "Bounds" | "Places" | "Lookup" | "UniqueLookup" | "PasswordOptions";

export interface Builtin {
  name: string;
  args: Arguments;
  implicit: boolean;
}

const rule = (name: string, args: Arguments): Builtin => ({ name, args, implicit: false });
const implicit = (name: string, args: Arguments): Builtin => ({ name, args, implicit: true });

export const BUILTINS: readonly Builtin[] = [
  rule("bail", "Bare"), implicit("required", "Bare"), rule("string", "Bare"), rule("min_value", "Number"),
  rule("max_value", "Number"), rule("between", "Bounds"), rule("decimal", "Places"), rule("multiple_of", "Number"),
  rule("gt", "Reference"), rule("gte", "Reference"), rule("lt", "Reference"), rule("lte", "Reference"),
  rule("date", "Bare"), rule("datetime", "Bare"), rule("timezone", "Bare"), rule("date_equals", "Reference"),
  rule("date_format", "DateFormats"), rule("after", "Reference"), rule("after_or_equal", "Reference"),
  rule("after_today", "Bare"), rule("today_or_after", "Bare"), rule("before_today", "Bare"),
  rule("today_or_before", "Bare"), rule("before", "Reference"), rule("before_or_equal", "Reference"),
  rule("max_length", "Count"), rule("min_items", "Count"), rule("max_items", "Count"), rule("list", "Bare"),
  rule("allowed_keys", "Choices"), rule("required_keys", "Choices"), rule("contains", "Values"),
  rule("doesnt_contain", "Values"), rule("distinct", "Bare"), rule("confirmed", "Bare"),
  rule("current_password", "Bare"), rule("password", "PasswordOptions"), rule("unique", "UniqueLookup"),
  rule("exists", "Lookup"), implicit("required_if", "Conditional"), rule("prohibited_if", "Conditional"),
  implicit("required_with", "References"), implicit("filled", "Bare"), implicit("present", "Bare"),
  implicit("missing", "Bare"), rule("prohibited", "Bare"), implicit("accepted", "Bare"), implicit("declined", "Bare"),
  rule("ascii", "Bare"), rule("alpha", "Bare"), rule("alpha_dash", "Bare"), rule("alpha_num", "Bare"),
  rule("lowercase", "Bare"), rule("uppercase", "Bare"), rule("email", "Bare"), rule("url", "Schemes"),
  rule("hex_color", "Bare"), rule("ip", "Bare"), rule("ipv4", "Bare"), rule("ipv6", "Bare"),
  rule("mac_address", "Bare"), rule("json", "Bare"), rule("uuid", "Uuid"), rule("ulid", "Bare"),
  rule("regex", "Pattern"), rule("not_regex", "Pattern"), rule("base64", "Bare"), rule("min_length", "Count"),
  rule("digits", "Count"), rule("min_digits", "Count"), rule("max_digits", "Count"),
  implicit("accepted_if", "Conditional"), implicit("declined_if", "Conditional"), implicit("present_if", "Conditional"),
  implicit("present_unless", "Conditional"), implicit("missing_if", "Conditional"),
  implicit("missing_unless", "Conditional"), implicit("required_unless", "Conditional"),
  rule("prohibited_unless", "Conditional"), implicit("required_if_accepted", "Reference"),
  implicit("required_if_declined", "Reference"), rule("prohibited_if_accepted", "Reference"),
  rule("prohibited_if_declined", "Reference"), rule("same", "Reference"), rule("different", "Reference"),
  implicit("required_with_all", "References"), implicit("required_without", "References"),
  implicit("required_without_all", "References"), implicit("present_with", "References"),
  implicit("present_with_all", "References"), implicit("missing_with", "References"),
  implicit("missing_with_all", "References"), rule("prohibits", "References"), rule("starts_with", "Choices"),
  rule("ends_with", "Choices"), rule("doesnt_start_with", "Choices"), rule("doesnt_end_with", "Choices"),
  rule("one_of", "Choices"), rule("not_one_of", "Choices"), rule("digits_between", "Range"), rule("file", "Bare"),
  rule("image", "Bare"), rule("mimes", "Choices"), rule("extensions", "Choices"), rule("min_kilobytes", "Count"),
  rule("max_kilobytes", "Count"),
];

export function usage(args: Arguments, name: string): string {
  switch (args) {
    case "Bare": return `\`${name}\` takes no arguments`;
    case "Uuid": return `expected \`${name}\` or \`${name}(7)\``;
    case "Pattern": return `expected \`${name}(r"...")\``;
    case "DateFormats": return `expected \`${name}("%Y-%m-%d", ...)\``;
    case "Count": case "Number": return `expected \`${name}(10)\``;
    case "Range": return `expected \`${name}(2, 4)\``;
    case "Conditional": return `expected \`${name}(other_field, value)\``;
    case "Reference": return `expected \`${name}(other_field)\``;
    case "References": return `expected \`${name}(other_field, ...)\``;
    case "Choices": return `expected \`${name}("value", ...)\``;
    case "Values": return `expected \`${name}(value, ...)\``;
    case "Schemes": return `expected \`${name}\` or \`${name}("https", ...)\``;
    case "Bounds": return `expected \`${name}(1, 10)\``;
    case "Places": return `expected \`${name}(2)\` or \`${name}(2, 4)\``;
    case "PasswordOptions":
      return `expected \`${name}\` or \`${name}(min = 8, max = 64, letters, mixed_case, numbers, symbols)\``;
    case "Lookup":
      return `expected \`${name}(Model::column)\`, \`${name}("table")\`, or \`${name}("table", "column")\`, and optionally \`filter = col("active").eq(true)\``;
    case "UniqueLookup":
      return `expected \`${name}(Model::column)\`, \`${name}("table")\`, or \`${name}("table", "column")\`, and optionally \`ignore = user\`, \`ignore = user("column")\`, \`ignore = route::<Model>("parameter")\`, or \`filter = col("active").eq(true)\``;
  }
}

const camel = (name: string): string => name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** `check_identifier`: a table or column name, optionally qualified (`users`, `app.users`). */
export function checkIdentifier(value: string): void {
  const isIdentifier = (part: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(part);
  const parts = value.split(".");
  if (parts.length > 2 || !parts.every(isIdentifier)) {
    throw new DeclarationError("expected a table or column name, optionally qualified, such as `users` or `app.users`");
  }
}

function checkScheme(scheme: string): void {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) {
    throw new DeclarationError("expected a scheme such as `https`, without `://`");
  }
}

/** `numeric_literal`: an integer or finite float literal, optionally negative. */
function numericLiteral(p: Parser): Num {
  const e = p.expr();
  if (e.k === "num") {
    if (e.float && !Number.isFinite(Number(e.v))) throw new DeclarationError("expected a finite numeric literal");
    const text = `${e.negative ? "-" : ""}${e.v}`;
    if (!Number.isFinite(Number(text))) throw new DeclarationError("expected a finite numeric literal");
    return new Num(text);
  }
  throw new DeclarationError("expected a finite numeric literal");
}

/** `RuleValue` from a literal expression. */
export function literalValue(e: Expr): InputValue {
  switch (e.k) {
    case "str": return e.v;
    case "bool": return e.v;
    case "null": return null;
    case "num": return Number(`${e.negative ? "-" : ""}${e.v}`);
    case "array": return e.items.map(literalValue);
    case "path":
      if (e.segments.join("::") === "serde_json::Value::Null") return null;
      throw new DeclarationError("expected a literal value");
    default: throw new DeclarationError("expected a literal value");
  }
}

export interface Target {
  scope: "field" | "item";
  /** The Rust name of the field the rules check. */
  fieldName: string;
  /** The checked value's type, without `Option`. */
  type: import("./types.ts").Type | undefined;
  /** The Rust names of the struct's fields, which rules that name another field may reference. */
  fields: readonly string[];
  /**
   * Turns a referenced Rust field path (`shipping.country`) into the submitted path. Rust does
   * this through the typed field navigator (`FieldNav`), which applies each struct's serde
   * renames; here the first segment is looked up in this struct and the rest in the nested
   * struct's declared fields.
   */
  resolve?: ((segments: readonly string[]) => string) | undefined;
}

/** `strsim`-style Damerau–Levenshtein distance, as `entries.rs:distance`. */
export function distance(left: string, right: string): number {
  const a = [...left];
  const b = [...right];
  const rows: number[][] = [Array.from({ length: b.length + 1 }, (_, i) => i)];
  for (let i = 1; i <= a.length; i += 1) {
    const row = new Array<number>(b.length + 1).fill(i);
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = rows[i - 1]![j - 1]! + (a[i - 1] !== b[j - 1] ? 1 : 0);
      row[j] = Math.min(substitution, rows[i - 1]![j]! + 1, row[j - 1]! + 1);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j]!, rows[i - 2]![j - 2]! + 1);
      }
    }
    rows.push(row);
  }
  return rows[a.length]![b.length]!;
}

export function closest(name: string, candidates: Iterable<string>): string | undefined {
  let best: [number, string] | undefined;
  for (const candidate of candidates) {
    const d = distance(name, candidate);
    if (d > Math.max(Math.floor(candidate.length / 3), 1)) continue;
    if (best === undefined || d < best[0]) best = [d, candidate];
  }
  return best?.[1];
}

function parseFieldRef(p: Parser, fail: () => DeclarationError): string[] {
  const first = p.peek();
  if (first?.t === "str") {
    throw new DeclarationError("name the field without quotes, as in `country` or `shipping.country`");
  }
  if (first?.t !== "ident") throw fail();
  p.next();
  const segments = [first.v];
  while (p.isPunct(".")) {
    p.pos += 1;
    const part = p.peek();
    if (part?.t !== "ident") throw fail();
    p.next();
    segments.push(part.v);
  }
  return segments;
}

/** `reference`: a rule that names another field must name a field of this struct. */
function reference(segments: readonly string[], target: Target): string {
  const fields = target.fields;
  const first = segments[0]!;
  if (!fields.includes(first)) {
    const near = closest(first, fields);
    throw new DeclarationError(
      `\`${first}\` isn't a field of this struct; name the Rust field${near === undefined ? "" : `; did you mean \`${near}\`?`}`,
    );
  }
  return target.resolve === undefined ? segments.join(".") : target.resolve(segments);
}

/** What a unique/exists rule's `ignore` and `filter` settings declared. */
export interface Lookup {
  kind: "unique" | "exists";
  table: string | undefined;
  column: string | undefined;
  modelColumn: string | undefined;
  /** The field's type, which the database rule binds. */
  type: import("./types.ts").Type | undefined;
  ignore: { user: true; column?: string } | { route: string; model: string | undefined } | undefined;
  filter: string | undefined;
  filterRoutes: Array<{ model: string; parameter: string }>;
}

/** The runner that executes `unique` and `exists`: install one that queries your database. */
export interface DatabaseRuleRunner {
  check(lookup: Lookup, field: Field): Promise<Message | undefined> | Message | undefined;
}

let runner: DatabaseRuleRunner | undefined;

/** Installs the {@link DatabaseRuleRunner}. Without one, `unique` and `exists` fail with an error naming this function. */
export function setDatabaseRuleRunner(next: DatabaseRuleRunner | undefined): void {
  runner = next;
}

class LookupRule implements DatabaseRule {
  readonly kind: "unique" | "exists";
  readonly table: string;
  readonly column: string;
  readonly lookup: Lookup;

  constructor(lookup: Lookup) {
    this.lookup = lookup;
    this.kind = lookup.kind;
    this.table = lookup.table ?? lookup.modelColumn?.split("::")[0] ?? "";
    this.column = lookup.column ?? lookup.modelColumn?.split("::")[1] ?? "";
  }

  check(field: Field): Promise<Message | undefined> | Message | undefined {
    if (runner === undefined) {
      throw new Error(`the \`${this.kind}\` rule needs a database: install one with setDatabaseRuleRunner()`);
    }
    return runner.check(this.lookup, field);
  }
}

function checkRouteCalls(e: Expr, found: Array<{ model: string; parameter: string }>): void {
  const usage = "name the model that the route parameter binds, as in `route::<Project>(\"project\")`, which is the model's key";
  if (e.k === "call" && e.func.k === "path" && e.func.segments.length === 1 && e.func.segments[0] === "route") {
    const [arg] = e.args;
    if (e.func.generics.length !== 1 || e.args.length !== 1 || arg?.k !== "str" || arg.v === "") {
      throw new DeclarationError(usage);
    }
    found.push({ model: e.func.generics[0]!, parameter: arg.v });
    return;
  }
  if (e.k === "call") { checkRouteCalls(e.func, found); e.args.forEach((a) => checkRouteCalls(a, found)); }
  else if (e.k === "method") { checkRouteCalls(e.receiver, found); e.args.forEach((a) => checkRouteCalls(a, found)); }
  else if (e.k === "field") checkRouteCalls(e.base, found);
}

function parseLookup(kind: "unique" | "exists", content: Parser, target: Target, fail: () => DeclarationError): Rule {
  const lookup: Lookup = {
    kind, table: undefined, column: undefined, modelColumn: undefined, type: target.type,
    ignore: undefined, filter: undefined, filterRoutes: [],
  };
  let typed: string[] | undefined;
  const first = content.peek();
  if (first?.t === "str") {
    content.next();
    checkIdentifier(first.v);
    lookup.table = first.v;
  } else {
    // `Model::column`
    const e = (() => { try { return content.expr(); } catch { throw fail(); } })();
    if (e.k !== "path" || e.segments.length < 2) throw fail();
    typed = e.segments;
    lookup.modelColumn = e.segments.join("::");
  }
  let seen = false;
  while (content.isPunct(",") ? (content.pos += 1, true) : false) {
    if (content.done) break;
    const next = content.peek();
    if (lookup.table !== undefined && lookup.column === undefined && lookup.ignore === undefined
      && lookup.filter === undefined && next?.t === "str") {
      content.next();
      checkIdentifier(next.v);
      lookup.column = next.v;
    } else if (kind === "unique" && lookup.ignore === undefined && next?.t === "ident" && next.v === "ignore") {
      content.next();
      lookup.ignore = parseIgnore(content, typed);
    } else if (lookup.filter === undefined && next?.t === "ident" && next.v === "filter") {
      content.next();
      if (!content.isPunct("=")) throw fail();
      content.pos += 1;
      const condition = content.expr();
      const found: Array<{ model: string; parameter: string }> = [];
      checkRouteCalls(condition, found);
      lookup.filter = condition.src;
      lookup.filterRoutes = found;
    } else {
      throw fail();
    }
    seen = true;
  }
  void seen;
  if (!content.done) throw fail();
  if (lookup.table !== undefined && lookup.column === undefined) {
    lookup.column = columnOf(target.fieldName);
  }
  return Rule.database(new LookupRule(lookup));
}

/** `Target::column`: the column a database rule checks unless it names one: the field's Rust name. */
function columnOf(name: string): string {
  try {
    checkIdentifier(name);
  } catch {
    throw new DeclarationError(`\`${name}\` isn't a column name; name the column, as in \`unique("table", "column")\``);
  }
  return name;
}

function parseIgnore(p: Parser, typed: string[] | undefined): NonNullable<Lookup["ignore"]> {
  const expected = (): DeclarationError => new DeclarationError("expected `user` or `route::<Model>(\"parameter\")`");
  if (!p.isPunct("=")) throw expected();
  p.pos += 1;
  const source = p.peek();
  if (source?.t !== "ident") throw expected();
  p.next();
  let model: string | undefined;
  if (p.isPunct("::")) {
    p.pos += 1;
    if (!p.isPunct("<")) throw expected();
    p.pos += 1;
    let text = "";
    while (!p.isPunct(">")) {
      const g = p.next();
      if (g === undefined) throw expected();
      text += g.v;
    }
    p.pos += 1;
    model = text;
  }
  let args: string[] = [];
  const group = p.group();
  if (group !== undefined) {
    args = group.commaSeparated((g) => {
      const t = g.next();
      if (t?.t !== "str") throw expected();
      return t.v;
    });
  }
  if (source.v === "user" && model === undefined && args.length === 0) return { user: true };
  if (source.v === "user" && model === undefined && args.length === 1) {
    checkIdentifier(args[0]!);
    return { user: true, column: args[0]! };
  }
  if (source.v === "route" && model === undefined) {
    if (args.length === 1 && args[0] !== "" && typed !== undefined) return { route: args[0]!, model: undefined };
    throw new DeclarationError("name the model that the route parameter binds, as in `route::<Team>(\"team\")`");
  }
  if (source.v === "route" && model !== undefined && args.length === 1 && args[0] !== "") {
    return { route: args[0]!, model };
  }
  throw expected();
}

function counts(p: Parser): number[] {
  return p.commaSeparated((g) => {
    const t = g.next();
    if (t?.t !== "num" || t.float) throw new Error("not an integer");
    return Number(t.v);
  });
}

type Shape = { kind: "bare" } | { kind: "assigned" } | { kind: "listed"; content: Parser };

function shapeOf(p: Parser): Shape {
  if (p.isPunct("=") && !p.isPunct("=", 1)) {
    p.pos += 1;
    return { kind: "assigned" };
  }
  const group = p.group();
  return group === undefined ? { kind: "bare" } : { kind: "listed", content: group };
}

/**
 * `Arguments::parse`: parses the arguments that follow a built-in rule's name. Returns the
 * rule, and the other fields it references (checked against `target.fields`).
 */
export function parseBuiltin(builtin: Builtin, p: Parser, target: Target): Rule {
  const name = builtin.name;
  const args = builtin.args;
  const fail = (): DeclarationError => new DeclarationError(usage(args, name));
  const shape = shapeOf(p);
  const ctor = (Rule as unknown as Record<string, (...a: unknown[]) => Rule>)[camel(name)]!;
  const call = (...a: unknown[]): Rule => ctor.apply(Rule, a);

  if (args === "Bare") {
    if (shape.kind !== "bare") throw fail();
    return call();
  }
  if (args === "Uuid") {
    if (shape.kind === "bare") return Rule.uuid(undefined);
    if (shape.kind !== "listed") throw fail();
    const t = shape.content.next();
    if (t?.t !== "num" || t.float) throw fail();
    if (shape.content.isPunct(",")) shape.content.pos += 1;
    if (!shape.content.done) throw fail();
    const version = Number(t.v);
    if (version > 8) throw new DeclarationError("expected UUID version 0 through 8");
    return Rule.uuid(version);
  }
  if (args === "Schemes" && shape.kind === "bare") return Rule.url(["http", "https"]);
  if (args === "PasswordOptions" && shape.kind === "bare") return Rule.password();
  if (shape.kind !== "listed") throw fail();
  const content = shape.content;
  const strings = (): string[] => content.commaSeparated((g) => {
    const t = g.next();
    if (t?.t !== "str") throw fail();
    return t.v;
  });
  const trailingEmpty = (): void => {
    if (content.isPunct(",")) content.pos += 1;
    if (!content.done) throw fail();
  };

  switch (args) {
    case "Pattern": {
      const t = content.next();
      if (t?.t !== "str") throw fail();
      trailingEmpty();
      try {
        return call(t.v);
      } catch (error) {
        if (error instanceof RegexError) throw new DeclarationError(error.message);
        throw error;
      }
    }
    case "Count": {
      const t = content.next();
      if (t?.t !== "num" || t.float) throw fail();
      trailingEmpty();
      return call(Number(t.v));
    }
    case "Number": {
      const value = numericLiteral(content);
      trailingEmpty();
      return call(value);
    }
    case "Schemes": {
      const schemes = strings();
      if (schemes.length === 0) throw fail();
      schemes.forEach(checkScheme);
      return Rule.url(schemes);
    }
    case "DateFormats": {
      const formats = strings();
      if (formats.length === 0) throw fail();
      try {
        return Rule.dateFormat(formats);
      } catch (error) {
        throw new DeclarationError(error instanceof Error ? error.message : String(error));
      }
    }
    case "Reference": {
      if (content.done) throw fail();
      const other = parseFieldRef(content, fail);
      trailingEmpty();
      return call(reference(other, target));
    }
    case "References": {
      const others: string[][] = [];
      while (!content.done) {
        others.push(parseFieldRef(content, fail));
        if (content.isPunct(",")) content.pos += 1;
        else break;
      }
      if (others.length === 0 || !content.done) throw fail();
      return call(others.map((o) => reference(o, target)));
    }
    case "Choices": {
      const choices = strings();
      if (choices.length === 0) throw fail();
      return call(choices);
    }
    case "Conditional": {
      if (content.done) throw fail();
      const other = parseFieldRef(content, fail);
      if (!content.isPunct(",")) throw fail();
      content.pos += 1;
      let value: InputValue;
      try {
        value = literalValue(content.expr());
      } catch {
        throw fail();
      }
      trailingEmpty();
      return call(reference(other, target), value);
    }
    case "Values": {
      let values: Expr[];
      try {
        values = content.commaSeparated((g) => g.expr());
      } catch {
        throw fail();
      }
      if (values.length === 0) throw fail();
      return call(values.map(literalValue));
    }
    case "Lookup": return parseLookup("exists", content, target, fail);
    case "UniqueLookup": return parseLookup("unique", content, target, fail);
    case "PasswordOptions": {
      let min: number | undefined;
      const calls: Array<(r: PasswordRule) => void> = [];
      const seen: string[] = [];
      while (!content.done) {
        const option = content.next();
        if (option?.t !== "ident") throw fail();
        if (seen.includes(option.v)) throw new DeclarationError(`\`${option.v}\` is set twice`);
        if (option.v === "min" || option.v === "max") {
          if (!content.isPunct("=")) throw fail();
          content.pos += 1;
          const n = content.next();
          if (n?.t !== "num" || n.float) throw fail();
          if (option.v === "min") min = Number(n.v);
          else calls.push((r) => r.max(Number(n.v)));
        } else if (["letters", "mixed_case", "numbers", "symbols"].includes(option.v)) {
          const method = camel(option.v) as "letters" | "mixedCase" | "numbers" | "symbols";
          calls.push((r) => r[method]());
        } else throw fail();
        seen.push(option.v);
        if (content.isPunct(",")) content.pos += 1;
        else break;
      }
      if (!content.done || seen.length === 0) throw fail();
      const password = PasswordRule.min(min ?? 8);
      for (const c of calls) c(password);
      return Rule.fromPassword(password);
    }
    case "Bounds": {
      let bounds: Num[];
      try {
        bounds = content.commaSeparated((g) => numericLiteral(g));
      } catch (error) {
        throw error;
      }
      if (bounds.length !== 2) throw fail();
      return Rule.between(bounds[0]!, bounds[1]!);
    }
    case "Range": {
      let list: number[];
      try { list = counts(content); } catch { throw fail(); }
      if (list.length === 2 && list[0]! <= list[1]!) return call(list[0], list[1]);
      if (list.length === 2) throw new DeclarationError("expected inclusive digit bounds with min <= max");
      throw fail();
    }
    case "Places": {
      let list: number[];
      try { list = counts(content); } catch { throw fail(); }
      if (list.length === 1) return Rule.decimal(list[0]!);
      if (list.length === 2 && list[0]! <= list[1]!) return Rule.decimalBetween(list[0]!, list[1]!);
      if (list.length === 2) throw new DeclarationError("expected inclusive decimal bounds with min <= max");
      throw fail();
    }
  }
  throw fail();
}

export const RULE_ALTERNATIVES: Record<string, string> = {
  min: "use `min_length`, `min_items` or `min_value`",
  max: "use `max_length`, `max_items` or `max_value`",
  in: "use `one_of`",
  not_in: "use `not_one_of`",
  nullable: "declare the field as `Option<T>`",
  sometimes: "declare the field as `Sometimes<T>`",
  integer: "declare the field with a numeric type, such as `u32` or `f64`",
  numeric: "declare the field with a numeric type, such as `u32` or `f64`",
  boolean: "declare the field as `bool`",
  array: "declare the field as a `Vec` or map",
};
