/**
 * The `#[derive(Validate)]` equivalent (`laravel-rust-validation-macros` `validation/mod.rs`,
 * `entries.rs`, `settings.rs`, `names.rs`).
 *
 * A Rust struct becomes `input({ field: declaration, ... }, options)`:
 *
 * | Rust | TypeScript |
 * |---|---|
 * | `struct Input { ... }` | `input({ ... })` |
 * | `name: Option<String>` | `{ type: t.option(t.string()) }` |
 * | `#[validate(required, max_length(255))]` | `validate: "required, max_length(255)"` (or an array of attribute bodies) |
 * | bare `#[validate]` | `validate: [true]` |
 * | `#[serde(rename_all = ..)]`, `rename`, `alias`, `skip`, `default` | `options.serde.renameAll`, field `serde: { rename, alias, skip, default }` |
 * | `#[transform(lowercase)]` | `transform: "lowercase"` |
 * | `#[validate(anyone / authenticated / form = "x")]` | `options.validate` or `options.anyone`, `authenticated`, `form` |
 * | custom rule `Slug`, `Slug::new().message("..")` | a `Rule.custom(...)` value in the `validate` array |
 *
 * `expand` is what the derive runs at compile time. It checks the whole declaration and throws
 * a {@link DeclarationError} with the macro's message, so a misspelled rule or a bad argument
 * fails when the validator is defined (module load), not on the first request.
 */
import {
  BUILTINS, closest, parseBuiltin, RULE_ALTERNATIVES, type Builtin, type Target,
} from "./builtins.ts";
import { DeclarationError, Parser, type Expr } from "./dsl.ts";
import { InvalidInput, ValidationError } from "./errors.ts";
import { isObject, type InputObject } from "./input.ts";
import { Rule, type ValidationRule } from "./rule.ts";
import { Rules, nullableSchema, type Schema, type SchemaSource } from "./rules.ts";
import {
  collectionItem, decodeStruct, sometimesInner, unwrapOption, type DecodedField, type StructType, type Type,
} from "./types.ts";

const FIELD_SETTINGS = ["nested", "each", "label", "invalid"];
const STRUCT_SETTINGS = ["form", "anyone", "authenticated", "authorize"];

/** A rule written as a value: a built `Rule`, or a custom {@link ValidationRule}. */
export type RuleValue = Rule | ValidationRule;
/** One `#[validate(..)]` attribute: its body text, a custom rule, or `true` for a bare `#[validate]`. */
export type ValidateAttr = string | true | RuleValue;

export interface SerdeField {
  rename?: string;
  alias?: string[];
  skip?: boolean;
  default?: boolean;
  /** Unsupported by the derive: declaring them is an error, as in Rust. */
  flatten?: boolean;
  deserializeWith?: string;
  with?: string;
  from?: string;
  tryFrom?: string;
  transparent?: boolean;
}

export interface FieldDecl {
  type?: Type;
  validate?: ValidateAttr | ValidateAttr[];
  serde?: SerdeField;
  /** `#[transform(..)]` attribute bodies. */
  transform?: string | true | Array<string | true>;
}

export type FieldInput = string | RuleValue | ValidateAttr[] | FieldDecl;

export type Authorize =
  | { kind: "anyone" }
  | { kind: "authenticated" }
  | { kind: "policy"; ability: string; models: string[] }
  | { kind: "function"; check: (request: Request) => boolean | Promise<boolean> };

export interface InputOptions {
  /** Struct-level `#[validate(..)]` bodies: `form = "login"`, `anyone`, `authenticated`, `authorize(..)`. */
  validate?: string | string[];
  form?: string;
  anyone?: boolean;
  authenticated?: boolean;
  authorize?: (request: Request) => boolean | Promise<boolean>;
  serde?: SerdeField & { renameAll?: string; denyUnknownFields?: boolean };
  /** A struct-level `#[transform]` is an error: transforms go on fields. */
  transform?: string | true | Array<string | true>;
  /** Rust's `rename_all` is spelled `serde.renameAll`; the field declarations. */
}

export interface Expansion {
  rules: Rules;
  form: string;
  authorize: Authorize | undefined;
  fields: DecodedField[];
  schema(): Schema;
}

// -- names.rs ------------------------------------------------------------------------------

const UNSUPPORTED_SERDE =
  "`Validate` doesn't support this serde attribute; declare the fields directly, or give the field its own type that derives `Newtype`";

function checkSerde(serde: SerdeField | undefined): void {
  if (serde === undefined) return;
  if (serde.flatten || serde.deserializeWith !== undefined || serde.with !== undefined
    || serde.from !== undefined || serde.tryFrom !== undefined || serde.transparent) {
    throw new DeclarationError(UNSUPPORTED_SERDE);
  }
}

/** `names.rs:rename`: serde's `rename_all` conventions. */
export function renameField(name: string, convention: string | undefined): string {
  if (convention === undefined) return name;
  const pascal = (): string => name.split("_").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
  switch (convention) {
    case "snake_case": case "lowercase": return name;
    case "UPPERCASE": case "SCREAMING_SNAKE_CASE": return name.toUpperCase();
    case "PascalCase": return pascal();
    case "camelCase": { const value = pascal(); return value.charAt(0).toLowerCase() + value.slice(1); }
    case "kebab-case": return name.replaceAll("_", "-");
    case "SCREAMING-KEBAB-CASE": return name.toUpperCase().replaceAll("_", "-");
    default: throw new DeclarationError("unsupported serde rename_all convention");
  }
}

// -- settings.rs ---------------------------------------------------------------------------

function parseStructSettings(
  attrs: string[],
  options: InputOptions,
): { form: string | undefined; authorize: Authorize | undefined } {
  let form = options.form;
  let authorize: Authorize | undefined;
  const set = (value: Authorize): void => {
    if (authorize !== undefined) throw new DeclarationError("the input already says who may submit it");
    authorize = value;
  };
  if (options.anyone) set({ kind: "anyone" });
  if (options.authenticated) set({ kind: "authenticated" });
  if (options.authorize) set({ kind: "function", check: options.authorize });
  const fieldOnly = new Set([...BUILTINS.map((b) => b.name), ...FIELD_SETTINGS]);
  for (const body of attrs) {
    const rulesError = (): DeclarationError => new DeclarationError("validation rules belong on input fields");
    const p = Parser.of(body);
    while (!p.done) {
      const name = p.peek();
      if (name?.t !== "ident") throw rulesError();
      p.next();
      if (name.v === "anyone") set({ kind: "anyone" });
      else if (name.v === "authenticated") set({ kind: "authenticated" });
      else if (name.v === "authorize") {
        const group = p.group();
        if (group === undefined) throw rulesError();
        const ability = group.expr();
        if (ability.k !== "path") throw rulesError();
        const models: string[] = [];
        while (group.isPunct(",")) {
          group.pos += 1;
          if (group.done) break;
          const source = group.expr();
          if (source.k !== "call" || source.func.k !== "path" || source.func.segments.join("::") !== "route") {
            throw new DeclarationError("a policy method's arguments are records that route parameters name, such as `route(\"post\")`");
          }
          const [parameter] = source.args;
          if (source.args.length !== 1 || parameter?.k !== "str") throw new DeclarationError("`route` takes one parameter's name");
          models.push(parameter.v);
        }
        set({ kind: "policy", ability: ability.src.replaceAll(" ", ""), models });
      } else if (name.v === "form") {
        if (form !== undefined && options.form === undefined) throw new DeclarationError("the form is already named");
        if (!p.isPunct("=")) throw rulesError();
        p.pos += 1;
        const value = p.next();
        if (value?.t !== "str") throw rulesError();
        if (value.v === "") throw new DeclarationError("the form needs a name");
        form = value.v;
      } else {
        const lower = /^[a-z]/.test(name.v);
        if (fieldOnly.has(name.v) || !lower) throw rulesError();
        const near = closest(name.v, STRUCT_SETTINGS);
        throw new DeclarationError(
          `unknown struct setting \`${name.v}\`; ${near !== undefined ? `did you mean \`${near}\`?` : "the struct takes `form = \"...\"`, `anyone`, `authenticated`, or `authorize(...)`"}`,
        );
      }
      if (p.isPunct(",")) p.pos += 1;
      else if (!p.done) throw rulesError();
    }
  }
  return { form, authorize };
}

// -- entries.rs ----------------------------------------------------------------------------

interface ItemSettings { label?: string; invalid?: string }

type Children =
  | { k: "nested" }
  | { k: "each"; settings: ItemSettings }
  | { k: "values"; entries: Entry[]; settings: ItemSettings };

type Entry =
  | { k: "builtin"; builtin: Builtin; rule: Rule }
  | { k: "custom"; rule: Rule }
  | { k: "children"; children: Children }
  | { k: "label"; v: string }
  | { k: "invalid"; v: string };

function unknownRule(name: string): DeclarationError {
  const alternative = RULE_ALTERNATIVES[name];
  const near = name.length > 2
    ? closest(name, [...BUILTINS.map((b) => b.name), ...FIELD_SETTINGS])
    : undefined;
  const help = alternative !== undefined ? `; ${alternative}` : near !== undefined ? `; did you mean \`${near}\`?` : "";
  return new DeclarationError(`validation rule \`${name}\` doesn't exist${help}`);
}

function unknownRuleName(e: Expr): string | undefined {
  return e.k === "path" && e.segments.length === 1 && e.generics.length === 0 && /^[a-z]/.test(e.segments[0]!)
    ? e.segments[0]
    : undefined;
}

/** `parse_chained_message`: an optional `.message("...")` chained onto a built-in rule. */
function chainedMessage(p: Parser): string | undefined {
  let message: string | undefined;
  while (p.isPunct(".")) {
    p.pos += 1;
    const method = p.next();
    const expected = "expected `.message(\"...\")`";
    if (method?.t !== "ident" || method.v !== "message") throw new DeclarationError(expected);
    const group = p.group();
    if (group === undefined) throw new DeclarationError(expected);
    const text = group.next();
    if (text?.t !== "str") throw new DeclarationError(expected);
    if (group.isPunct(",")) group.pos += 1;
    if (!group.done) throw new DeclarationError(expected);
    if (message !== undefined) throw new DeclarationError("duplicate validation message");
    message = text.v;
  }
  return message;
}

/** `parse_item_settings`: `.label("...")` and `.invalid("...")` chained onto `each`. */
function itemSettings(p: Parser): ItemSettings {
  const settings: ItemSettings = {};
  while (p.isPunct(".")) {
    p.pos += 1;
    const method = p.next();
    let expected: string;
    if (method?.t === "ident" && method.v === "label") expected = "expected `.label(\"...\")`";
    else if (method?.t === "ident" && method.v === "invalid") expected = "expected `.invalid(\"...\")`";
    else throw new DeclarationError("expected `.label(\"...\")` or `.invalid(\"...\")`");
    const group = p.group();
    if (group === undefined) throw new DeclarationError(expected);
    const text = group.next();
    if (text?.t !== "str") throw new DeclarationError(expected);
    if (group.isPunct(",")) group.pos += 1;
    if (!group.done) throw new DeclarationError(expected);
    if (method.v === "label") {
      if (settings.label !== undefined) throw new DeclarationError("duplicate validation label");
      settings.label = text.v;
    } else {
      if (settings.invalid !== undefined) throw new DeclarationError("duplicate `invalid` message");
      settings.invalid = text.v;
    }
  }
  return settings;
}

function parseEntries(p: Parser, target: Target): Entry[] {
  const entries: Entry[] = [];
  while (!p.done) {
    entries.push(parseEntry(p, target));
    if (p.done) break;
    if (!p.isPunct(",")) throw new DeclarationError("expected `,`");
    p.pos += 1;
  }
  return entries;
}

function parseEntry(p: Parser, target: Target): Entry {
  const head = p.peek();
  if (head?.t === "ident" && !p.isPunct("::", 1)) {
    const name = head.v;
    const builtin = BUILTINS.find((b) => b.name === name);
    if (builtin !== undefined) {
      p.next();
      let rule = parseBuiltin(builtin, p, target);
      const message = chainedMessage(p);
      if (message !== undefined) {
        if (name === "bail") throw new DeclarationError("`bail` doesn't fail with a message");
        rule = rule.message(message);
      }
      return { k: "builtin", builtin, rule };
    }
    const setting = parseSetting(name, p, target);
    if (setting !== undefined) return setting;
    if (name === "messages") {
      throw new DeclarationError("attach `.message(\"...\")` to each rule, or use `invalid = \"...\"` for type errors");
    }
    if (STRUCT_SETTINGS.includes(name)) {
      throw new DeclarationError(`\`${name}\` configures the struct, so it belongs in \`#[validate(..)]\` above the struct`);
    }
    if (name === "in") throw unknownRule(name);
  }
  const expression: Expr = p.expr();
  if (expression.k === "assign") {
    const left = unknownRuleName(expression.left);
    if (left !== undefined && ["str", "num", "bool", "null"].includes(expression.right.k)) throw unknownRule(left);
    if (left !== undefined) {
      throw new DeclarationError("custom rules don't take a name; attach `.message(\"...\")` directly to the rule");
    }
    throw new DeclarationError("custom rules must be Rust expressions, such as `Slug::new()`");
  }
  // Peel a trailing `.message("...")`, as `peel_custom_message` does.
  let receiver: Expr = expression;
  if (receiver.k === "method" && receiver.method === "message") {
    const [arg] = receiver.args;
    if (receiver.args.length !== 1 || arg?.k !== "str") throw new DeclarationError("expected `.message(\"...\")`");
    if (receiver.receiver.k === "method" && receiver.receiver.method === "message") {
      throw new DeclarationError("duplicate validation message");
    }
    receiver = receiver.receiver;
  }
  const unknown = unknownRuleName(receiver);
  if (unknown !== undefined) throw unknownRule(unknown);
  throw new DeclarationError(
    `custom rules are values in TypeScript: pass \`Rule.custom(...)\` in the \`validate\` array instead of \`${expression.src}\``,
  );
}

function parseSetting(name: string, p: Parser, target: Target): Entry | undefined {
  const bare = (): boolean => p.done || p.isPunct(",");
  const usage = (message: string): DeclarationError => new DeclarationError(message);
  if ((name === "nested" || name === "each") && target.scope === "item") {
    throw new DeclarationError("use a validated item struct for nested `each` rules");
  }
  if (name === "label" && target.scope === "item") {
    throw usage("chain `.label(\"...\")` onto `each(...)`, as in `each(...).label(\"...\")`");
  }
  if (name === "invalid" && target.scope === "item") {
    throw usage("chain `.invalid(\"...\")` onto `each(...)`, as in `each(...).invalid(\"...\")`");
  }
  if (name === "nested") {
    p.next();
    if (!bare()) throw usage("`nested` takes no arguments");
    return { k: "children", children: { k: "nested" } };
  }
  if (name === "each") {
    p.next();
    if (!bare() && !p.isPunct("(") && !p.isPunct(".")) throw usage("expected `each` or `each(rule, ...)`");
    const collection = target.type === undefined ? undefined : collectionItem(target.type);
    if (target.type !== undefined && collection === undefined) throw new DeclarationError("`each` requires a `Vec` or map field");
    let entries: Entry[] | undefined;
    const group = p.group();
    if (group !== undefined) {
      const item = collection === undefined ? undefined : unwrapOption(collection.item)[1];
      entries = parseEntries(group, { ...target, scope: "item", type: item });
    }
    const settings = itemSettings(p);
    return {
      k: "children",
      children: entries === undefined ? { k: "each", settings } : { k: "values", entries, settings },
    };
  }
  if (name === "label" || name === "invalid") {
    p.next();
    const expected = `expected \`${name} = "..."\``;
    if (!p.isPunct("=")) throw usage(expected);
    p.pos += 1;
    const value = p.next();
    if (value?.t !== "str") throw usage(expected);
    return name === "label" ? { k: "label", v: value.v } : { k: "invalid", v: value.v };
  }
  return undefined;
}

/** `ParsedRules`: a field's or an item's entries, collected. */
class ParsedRules {
  rules: Rule[] = [];
  builtins = new Set<string>();
  requiredPosition = 0;
  children: Children | undefined;
  label: string | undefined;
  invalid: string | undefined;

  constructor(entries: Iterable<Entry>) {
    for (const entry of entries) {
      switch (entry.k) {
        case "builtin": {
          const repeatable = entry.builtin.args === "Conditional" || entry.builtin.args === "References";
          if (this.builtins.has(entry.builtin.name) && !repeatable) throw new DeclarationError("duplicate validation rule");
          this.builtins.add(entry.builtin.name);
          this.rules.push(entry.rule);
          if (entry.builtin.implicit) this.requiredPosition = this.rules.length;
          break;
        }
        case "custom": this.rules.push(entry.rule); break;
        case "label":
          if (this.label !== undefined) throw new DeclarationError("duplicate validation label");
          this.label = entry.v;
          break;
        case "invalid":
          if (this.invalid !== undefined) throw new DeclarationError("duplicate `invalid` message");
          this.invalid = entry.v;
          break;
        case "children":
          if (this.children !== undefined) throw new DeclarationError("a field takes one `nested`, `each`, or bare `#[validate]`");
          this.children = entry.children;
          break;
      }
    }
  }

  isEmpty(): boolean {
    return this.rules.length === 0 && this.children === undefined && this.label === undefined && this.invalid === undefined;
  }

  /** `rule_list`: the rules, with the type check that a `String` or `Password` (or a format type) needs after the presence rules. */
  ruleList(type: Type | undefined): Rule[] {
    const rules = [...this.rules];
    if (type?.k === "password") rules.splice(this.requiredPosition, 0, Rule.passwordType());
    else if (type?.k === "string" && !this.builtins.has("string")) rules.splice(this.requiredPosition, 0, Rule.stringType());
    else if (type !== undefined) {
      const format = formatCheck(type);
      if (format !== undefined && !this.builtins.has(format[0])) rules.splice(this.requiredPosition, 0, format[1]);
    }
    return rules;
  }
}

function formatCheck(type: Type): [string, Rule] | undefined {
  switch (type.k) {
    case "ip": return ["ip", Rule.ip().impliedByType()];
    case "ipv4": return ["ipv4", Rule.ipv4().impliedByType()];
    case "ipv6": return ["ipv6", Rule.ipv6().impliedByType()];
    case "uuid": return ["uuid", Rule.uuid(undefined).impliedByType()];
    case "ulid": return ["ulid", Rule.ulid().impliedByType()];
    case "date": return ["date", Rule.date().impliedByType()];
    case "timestamp": return ["datetime", Rule.datetime().impliedByType()];
    default: return undefined;
  }
}

function isRuleValue(value: unknown): value is RuleValue {
  return value instanceof Rule || (typeof value === "object" && value !== null && typeof (value as ValidationRule).validate === "function");
}

function attrEntries(attr: ValidateAttr, target: Target, bareChildren: Children): Entry[] {
  if (attr === true) return [{ k: "children", children: bareChildren }];
  if (typeof attr === "string") return parseEntries(Parser.of(attr), target);
  return [{ k: "custom", rule: attr instanceof Rule ? attr : Rule.custom(attr) }];
}

// -- transform -----------------------------------------------------------------------------

function parseTransform(decl: FieldDecl["transform"]): "lowercase" | "uppercase" | undefined {
  if (decl === undefined) return undefined;
  const attrs = Array.isArray(decl) ? decl : [decl];
  let found: "lowercase" | "uppercase" | undefined;
  const usage = "use `#[transform(lowercase)]` or `#[transform(uppercase)]`";
  for (const attr of attrs) {
    if (attr === true) throw new DeclarationError(usage);
    const p = Parser.of(attr);
    if (p.done) throw new DeclarationError(usage);
    const first = p.peek();
    if (first?.t !== "ident") throw new DeclarationError(usage);
    p.next();
    const names = [first.v];
    while (p.isPunct(",")) {
      p.pos += 1;
      const next = p.next();
      if (next?.t !== "ident") break;
      names.push(next.v);
    }
    if (names.length > 1) {
      throw new DeclarationError("use either `#[transform(lowercase)]` or `#[transform(uppercase)]`, not multiple transforms");
    }
    if (first.v !== "lowercase" && first.v !== "uppercase") {
      throw new DeclarationError(`unknown transform \`${first.v}\`; use \`lowercase\` or \`uppercase\``);
    }
    if (found !== undefined) {
      throw new DeclarationError("duplicate `#[transform(..)]` attribute; choose either `lowercase` or `uppercase`");
    }
    found = first.v;
  }
  return found;
}

// -- expand --------------------------------------------------------------------------------

function normalize(decl: FieldInput): FieldDecl {
  if (typeof decl === "string" || Array.isArray(decl) || isRuleValue(decl)) {
    return { validate: decl as ValidateAttr | ValidateAttr[] };
  }
  return decl;
}

function toArray<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/** The schema a type contributes to its parents: a validated struct's rules, a list or map of them. */
export function typeSchema(type: Type | undefined): Schema | undefined {
  if (type === undefined) return undefined;
  switch (type.k) {
    case "option": { const inner = typeSchema(type.inner); return inner && nullableSchema(inner); }
    case "sometimes": return typeSchema(type.inner);
    case "struct": return { t: "object", rules: (type.struct() as unknown as { rules(): Rules }).rules?.() ?? new Rules() };
    case "vec": case "set": { const inner = typeSchema(type.item); return inner && { t: "list", inner }; }
    case "map": { const inner = typeSchema(type.value); return inner && { t: "map", inner }; }
    case "password": return { t: "password" };
    default: return undefined;
  }
}

/**
 * The derive's expansion of a struct: its rules, form name, authorization and field table.
 * Throws {@link DeclarationError} for every declaration the derive rejects at compile time.
 */
export function expand(fieldDecls: Record<string, FieldInput>, options: InputOptions = {}): Expansion {
  if (options.transform !== undefined) {
    throw new DeclarationError("`#[transform(..)]` goes on individual fields, not the struct");
  }
  if (!isObject(fieldDecls)) throw new DeclarationError("`Validate` requires a struct with named fields");
  const { form, authorize } = parseStructSettings(toArray(options.validate), options);
  checkSerde(options.serde);
  const container = options.serde ?? {};

  const normalized = Object.entries(fieldDecls).map(([key, decl]) => [key, normalize(decl)] as const);
  for (const [, decl] of normalized) checkSerde(decl.serde);
  const rustNames = normalized.filter(([, decl]) => !decl.serde?.skip).map(([key]) => key);
  const submittedName = new Map(
    normalized.filter(([, decl]) => !decl.serde?.skip)
      .map(([key, decl]) => [key, decl.serde?.rename ?? renameField(key, options.serde?.renameAll)] as const),
  );
  const typeOf = new Map(normalized.map(([key, decl]) => [key, decl.type] as const));
  /** `FieldNav`: a Rust field path becomes the submitted path, through each struct's renames. */
  const resolve = (segments: readonly string[]): string => {
    const [first, ...rest] = segments;
    const out = [submittedName.get(first!) ?? first!];
    let type = typeOf.get(first!);
    for (const segment of rest) {
      let inner = type;
      while (inner !== undefined && (inner.k === "option" || inner.k === "sometimes")) inner = inner.inner;
      const struct = inner?.k === "struct" ? inner.struct() : undefined;
      const field = struct?.fieldDecls.find((decl) => decl.key === segment);
      out.push(field?.name ?? segment);
      type = field?.type;
    }
    return out.join(".");
  };

  const rules = new Rules();
  const fields: DecodedField[] = [];
  for (const [key, decl] of normalized) {
    const serde = decl.serde ?? {};
    const transform = parseTransform(decl.transform);
    const sometimes = sometimesInner(decl.type);
    const [nullable, ty] = unwrapOption(sometimes ?? decl.type);
    const collection = ty === undefined ? undefined : collectionItem(ty);
    const target: Target = { scope: "field", fieldName: key, type: ty, fields: rustNames, resolve };

    const entries: Entry[] = [];
    const bareChildren: Children = collection !== undefined ? { k: "each", settings: {} } : { k: "nested" };
    for (const attr of toArray(decl.validate)) entries.push(...attrEntries(attr, target, bareChildren));
    const parsed = new ParsedRules(entries);

    if (serde.skip) {
      if (!parsed.isEmpty()) throw new DeclarationError("a skipped input field cannot have validation rules");
      if (transform !== undefined) throw new DeclarationError("a skipped input field cannot have a transform");
      continue;
    }
    const fieldName = serde.rename ?? renameField(key, container.renameAll);
    if (fieldName.includes(".") || (serde.alias ?? []).some((alias) => alias.includes("."))) {
      throw new DeclarationError("`Validate` doesn't support literal dotted input names");
    }
    for (const lookup of ["unique", "exists"]) {
      if (parsed.builtins.has(lookup) && ty !== undefined && collectionItem(unwrapOption(ty)[1]) !== undefined) {
        throw new DeclarationError(`\`${lookup}\` checks one value; check each entry of a list or map with \`each(${lookup}(..))\``);
      }
    }

    rules.field(fieldName, parsed.ruleList(ty));
    if (nullable) rules.nullable(fieldName);
    if (sometimes !== undefined) rules.sometimes(fieldName);
    for (const alias of serde.alias ?? []) rules.alias(fieldName, alias);
    if (collection?.keyed) rules.keyed(fieldName);
    if (collection !== undefined && !collection.keyed) rules.asList(fieldName);
    const itemNullable = collection !== undefined && unwrapOption(collection.item)[0];

    const applyPresentation = (): void => {
      if (parsed.label !== undefined) rules.label(fieldName, parsed.label);
      if (parsed.invalid !== undefined) rules.invalid(fieldName, parsed.invalid);
    };
    const applyItemSettings = (settings: ItemSettings): void => {
      if (settings.label !== undefined) rules.itemLabel(fieldName, settings.label);
      if (settings.invalid !== undefined) rules.itemInvalid(fieldName, settings.invalid);
      if (itemNullable) rules.nullableItems(fieldName);
    };

    const children = parsed.children;
    if (children === undefined) {
      applyPresentation();
      const schema = typeSchema(ty);
      if (schema !== undefined) rules.nested(fieldName, { schema: () => schema });
    } else if (children.k === "nested") {
      rules.nested(fieldName, { schema: () => typeSchema(ty) ?? { t: "object", rules: new Rules() } });
      applyPresentation();
    } else if (children.k === "each") {
      const item = collection === undefined ? undefined : unwrapOption(collection.item)[1];
      const itemSchema = typeSchema(item);
      rules.each(fieldName, { schema: () => itemSchema ?? { t: "object", rules: new Rules() } });
      applyItemSettings(children.settings);
      applyPresentation();
    } else {
      const item = collection === undefined ? undefined : unwrapOption(collection.item)[1];
      const itemTarget: Target = { scope: "item", fieldName: key, type: item, fields: rustNames, resolve };
      void itemTarget;
      const itemParsed = new ParsedRules(children.entries);
      rules.eachValue(fieldName, itemParsed.ruleList(item));
      applyItemSettings(children.settings);
      applyPresentation();
      const itemSchema = typeSchema(item);
      if (itemSchema !== undefined && itemSchema.t === "object") {
        rules.each(fieldName, { schema: () => itemSchema });
      }
    }

    fields.push({
      key,
      name: fieldName,
      aliases: serde.alias ?? [],
      type: decl.type,
      hasDefault: serde.default === true || container.default === true,
      transform,
    });
  }
  return {
    rules,
    form: form ?? "default",
    authorize,
    fields,
    schema: () => ({ t: "object", rules }),
  };
}

/**
 * `expand_query`: the expansion of a query-string struct. Returns the fields that fall back to
 * `null` or their default when missing, blank or invalid (`Lenient::Fields`), or `"all"`
 * (`#[serde(default)]` on the struct).
 */
export function expandQuery(
  fieldDecls: Record<string, FieldInput>,
  options: InputOptions = {},
): { lenient: "all" | string[] } {
  const { form, authorize } = parseStructSettings(toArray(options.validate), options);
  if (form !== undefined || authorize !== undefined) {
    throw new DeclarationError("query structs don't use form authorization or form names");
  }
  const container = options.serde ?? {};
  if (container.default) return { lenient: "all" };
  const lenient: string[] = [];
  for (const [key, raw] of Object.entries(fieldDecls)) {
    const decl = normalize(raw);
    const serde = decl.serde ?? {};
    if (serde.skip) continue;
    const fallback = decl.type?.k === "option" || decl.type?.k === "sometimes" || serde.default === true;
    if (!fallback) continue;
    lenient.push(serde.rename ?? renameField(key, container.renameAll));
  }
  return { lenient };
}

// -- input() -------------------------------------------------------------------------------

/**
 * A validated input type: the value `#[derive(Validate)]` makes a struct into. It holds the
 * declared rules, decodes submitted input into a typed value, and validates it.
 */
export class InputType<T = Record<string, unknown>> implements StructType, SchemaSource {
  readonly expansion: Expansion;
  readonly denyUnknownFields: boolean;

  constructor(expansion: Expansion, denyUnknownFields: boolean) {
    this.expansion = expansion;
    this.denyUnknownFields = denyUnknownFields;
  }

  get fieldDecls(): ReadonlyArray<DecodedField> { return this.expansion.fields; }
  /** `Validate::form`: `default` unless the struct names another with `form = "login"`. */
  get form(): string { return this.expansion.form; }
  /** `Validate::declared_rules`: the rules, in declaration order. */
  rules(): Rules { return this.expansion.rules.clone(); }
  schema(): Schema { return this.expansion.schema(); }
  get authorize(): Authorize | undefined { return this.expansion.authorize; }

  /**
   * Decodes and validates untyped input: the work `Request::validate` does after `authorize`.
   * Resolves to the typed value, or rejects with a {@link ValidationError}.
   */
  async validate(input: InputObject, request?: unknown): Promise<T> {
    const prepared = applyTransforms(this.expansion.fields, input);
    const outcome = decodeStruct<T>(this, prepared);
    const validation = await this.expansion.rules.clone().run(prepared, outcome.failedPaths, request);
    const decodeFailed = outcome.errors.length > 0 || outcome.value === undefined;
    validation.mergeDecodeErrors(outcome.errors);
    if (decodeFailed || !validation.errors.isEmpty()) {
      const submitted = typeof input["_form"] === "string" && input["_form"] !== "" ? input["_form"] : this.form;
      throw ValidationError.invalid(validation.errors.forForm(submitted));
    }
    return outcome.value as T;
  }

  /** `Validate::validate` for a value already built: validates it as submitted input. */
  async check(value: InputObject): Promise<void> {
    await this.validate(value);
  }
}

/** Lowercases or uppercases the submitted text of fields declared with `transform`. */
function applyTransforms(fields: readonly DecodedField[], input: InputObject): InputObject {
  if (!fields.some((field) => field.transform !== undefined)) return input;
  const copy: InputObject = { ...input };
  for (const field of fields) {
    if (field.transform === undefined) continue;
    const name = [field.name, ...field.aliases].find((n) => Object.hasOwn(copy, n));
    if (name === undefined) continue;
    const confirmation = `${name}_confirmation`;
    const apply = (value: unknown): unknown =>
      typeof value === "string" ? (field.transform === "lowercase" ? value.toLowerCase() : value.toUpperCase())
        : Array.isArray(value) ? value.map(apply) : value;
    copy[name] = apply(copy[name]) as InputObject[string];
    if (Object.hasOwn(copy, confirmation)) copy[confirmation] = apply(copy[confirmation]) as InputObject[string];
  }
  return copy;
}

/**
 * Defines a validated input type from its field declarations (see the module comment for the
 * mapping from `#[derive(Validate)]`). Throws {@link DeclarationError} for anything the derive
 * would reject at compile time.
 *
 * ```ts
 * const StorePost = input({
 *   title: { type: t.string(), validate: "bail, required, max_length(255)" },
 *   tags: { type: t.vec(t.string()), validate: "max_items(10), each(required, max_length(50)).label('tag')" },
 * }, { anyone: true });
 * const post = await StorePost.validate({ title: "Hello", tags: [] });
 * ```
 */
export function input<T = Record<string, unknown>>(
  fields: Record<string, FieldInput>,
  options: InputOptions = {},
): InputType<T> {
  return new InputType<T>(expand(fields, options), options.serde?.denyUnknownFields === true);
}

export { InvalidInput, isObject };
