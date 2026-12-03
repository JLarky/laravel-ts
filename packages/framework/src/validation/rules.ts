import { InvalidInput, RuleError, ValidationError } from "./errors.ts";
import { Field, type DecodeFailure, type FieldRules } from "./field.ts";
import {
  blank, childPath, descend, get, isListIndex, isObject, listEntries, listItem, sortedListEntries,
  type InputObject, type InputValue,
} from "./input.ts";
import { DEFAULT_PRESENTATION, Message, type Presentation } from "./messages.ts";
import { Rule } from "./rule.ts";

/**
 * `mod.rs` `Schema`: the structural shape of a validated type, used for standalone
 * `Rules.validate`, field labels and dotted-path resolution.
 */
export type Schema =
  | { t: "object"; rules: Rules }
  | { t: "list"; inner: Schema }
  | { t: "map"; inner: Schema }
  | { t: "nullable"; inner: Schema }
  | { t: "and"; rules: Rule[]; inner: Schema }
  | { t: "values"; rules: Rule[] }
  | { t: "password" };

/** `Schema::nullable`: collapses redundant nested `nullable` layers. */
export function nullableSchema(inner: Schema): Schema {
  return inner.t === "nullable" ? inner : { t: "nullable", inner };
}

/** Anything that supplies a schema: a `Rules`, or a validator built with `input()`. */
export interface SchemaSource {
  schema(): Schema;
}

function isCollection(schema: Schema): boolean {
  if (schema.t === "list" || schema.t === "map") return true;
  if (schema.t === "nullable" || schema.t === "and") return isCollection(schema.inner);
  return false;
}

function peelNullable(schema: Schema): Schema {
  let current = schema;
  while (current.t === "nullable") current = current.inner;
  return current;
}

function attachToItem(schema: Schema, rules: Rule[]): Schema {
  if (rules.length === 0) return schema;
  switch (schema.t) {
    case "nullable": return nullableSchema(attachToItem(schema.inner, rules));
    case "and": return { t: "and", rules: [...schema.rules, ...rules], inner: schema.inner };
    case "values": return { t: "values", rules: [...schema.rules, ...rules] };
    default: return { t: "and", rules, inner: schema };
  }
}

function attachItemRules(schema: Schema, rules: Rule[]): Schema {
  switch (schema.t) {
    case "nullable": return nullableSchema(attachItemRules(schema.inner, rules));
    case "list": return { t: "list", inner: attachToItem(schema.inner, rules) };
    case "map": return { t: "map", inner: attachToItem(schema.inner, rules) };
    default: return attachToItem(schema, rules);
  }
}

type Children =
  | { kind: "schema"; schema: () => Schema }
  | { kind: "each"; schema: () => Schema };

/** `mod.rs` `Definition`: everything declared for one field. */
class Definition {
  rules: Rule[] = [];
  nullable = false;
  sometimes = false;
  aliases: string[] = [];
  children: Children | undefined;
  eachRules: Rule[] | undefined;
  list = false;
  keyed = false;
  nullableItems = false;
  presentation: Presentation = {};
  itemPresentation: Presentation = {};

  names(declared: string): string[] {
    return [declared, ...this.aliases];
  }

  submittedDirect(declared: string, object: InputObject): [string, InputValue] | undefined {
    for (const name of this.names(declared)) {
      const value = get(object, name);
      if (value !== undefined) return [name, value];
    }
    return undefined;
  }

  hasItemSettings(): boolean {
    return this.nullableItems || this.itemPresentation.label !== undefined || this.itemPresentation.invalid !== undefined;
  }

  resolvedSchema(): Schema | undefined {
    const wrap = (inner: Schema): Schema => {
      const item = this.nullableItems ? nullableSchema(inner) : inner;
      return this.keyed ? { t: "map", inner: item } : { t: "list", inner: item };
    };
    const { children, eachRules } = this;
    if (children === undefined && eachRules === undefined) return undefined;
    if (children === undefined) return wrap({ t: "values", rules: eachRules! });
    if (children.kind === "each") {
      return wrap(eachRules === undefined ? children.schema() : attachToItem(children.schema(), eachRules));
    }
    return eachRules === undefined ? children.schema() : attachItemRules(children.schema(), eachRules);
  }

  isCollectionSchema(): boolean {
    if (this.eachRules !== undefined) return true;
    if (this.children === undefined) return false;
    if (this.children.kind === "each") return true;
    return isCollection(this.children.schema());
  }

  clone(): Definition {
    const copy = new Definition();
    copy.rules = [...this.rules];
    copy.nullable = this.nullable;
    copy.sometimes = this.sometimes;
    copy.aliases = [...this.aliases];
    copy.children = this.children;
    copy.eachRules = this.eachRules === undefined ? undefined : [...this.eachRules];
    copy.list = this.list;
    copy.keyed = this.keyed;
    copy.nullableItems = this.nullableItems;
    copy.presentation = { ...this.presentation };
    copy.itemPresentation = { ...this.itemPresentation };
    return copy;
  }
}

const asSchema = (source: Rules | SchemaSource): (() => Schema) =>
  () => (source instanceof Rules ? { t: "object", rules: source } : source.schema());

export type RuleList = Iterable<Rule>;

/**
 * `mod.rs` `Rules`: a set of rules keyed by input field, with dotted paths for nested fields
 * and list items. Methods return the same `Rules`, so declarations chain as in Rust.
 *
 * ```ts
 * const rules = new Rules().field("name", [Rule.required(), Rule.string(), Rule.maxLength(100)]);
 * await rules.validate({ name: "Taylor" }); // resolves; rejects with ValidationError otherwise
 * ```
 */
export class Rules implements FieldRules, SchemaSource {
  readonly #defs = new Map<string, Definition>();

  #entry(name: string): Definition {
    let def = this.#defs.get(name);
    if (def === undefined) {
      def = new Definition();
      this.#defs.set(name, def);
    }
    return def;
  }

  /** `Rules::field`: adds rules to a field, after any it already has. */
  field(name: string, rules: RuleList): this {
    this.#entry(name).rules.push(...rules);
    return this;
  }
  label(name: string, label: string): this { this.#entry(name).presentation.label = label; return this; }
  invalid(name: string, message: string): this { this.#entry(name).presentation.invalid = message; return this; }
  itemLabel(name: string, label: string): this { this.#entry(name).itemPresentation.label = label; return this; }
  itemInvalid(name: string, message: string): this { this.#entry(name).itemPresentation.invalid = message; return this; }
  /** `Rules::nullable`: a `null` value passes the field's ordinary rules (an `Option<T>` field). */
  nullable(name: string): this { this.#entry(name).nullable = true; return this; }
  /** `Rules::sometimes`: a missing field skips all of its rules, including `required`. */
  sometimes(name: string): this { this.#entry(name).sometimes = true; return this; }
  alias(name: string, alias: string): this { this.#entry(name).aliases.push(alias); return this; }

  /** `Rules::nested`: the field is an object validated with another type's rules. */
  nested(name: string, type: Rules | SchemaSource): this {
    const def = this.#entry(name);
    def.children = { kind: "schema", schema: asSchema(type) };
    def.eachRules = undefined;
    return this;
  }

  /** `Rules::each`: each entry of the list or map is an object validated with another type's rules. */
  each(name: string, type: Rules | SchemaSource): this {
    this.#entry(name).children = { kind: "each", schema: asSchema(type) };
    return this;
  }

  /** `Rules::each_value`: rules for each entry of a list or map. */
  eachValue(name: string, rules: RuleList): this {
    const def = this.#entry(name);
    if (def.children?.kind === "schema" && !isCollection(def.children.schema())) def.children = undefined;
    (def.eachRules ??= []).push(...rules);
    return this;
  }
  /** `Rules::keyed`: the field is a map; `each` rules check its values. */
  keyed(name: string): this { this.#entry(name).keyed = true; return this; }
  nullableItems(name: string): this { this.#entry(name).nullableItems = true; return this; }
  /** `Rules::__list`: the field is a list, so dotted paths resolve its items by position. */
  asList(name: string): this { this.#entry(name).list = true; return this; }

  /** Declared field names, in declaration order. */
  get names(): string[] { return [...this.#defs.keys()]; }

  entries(): ReadonlyMap<string, Definition> { return this.#defs; }

  schema(): Schema { return { t: "object", rules: this }; }

  clone(): Rules {
    const copy = new Rules();
    for (const [name, def] of this.#defs) copy.#defs.set(name, def.clone());
    return copy;
  }

  hasConfirmed(): boolean {
    for (const def of this.#defs.values()) {
      if (def.rules.some((rule) => rule.isConfirmed) || def.eachRules?.some((rule) => rule.isConfirmed)) return true;
    }
    return false;
  }

  /**
   * `Rules::validate`: validates untyped input. Resolves when the input passes; rejects with
   * a {@link ValidationError} holding the field errors (`kind: "invalid"`), or the failure of
   * a check that couldn't run (`kind: "failed"`).
   */
  async validate(input: InputObject, request?: unknown): Promise<void> {
    const validation = await this.run(input, new Map(), request);
    if (!validation.errors.isEmpty()) throw ValidationError.invalid(validation.errors);
  }

  /** The engine behind {@link validate}: `validate_decoded` in `mod.rs`. */
  async run(
    input: InputObject,
    failedPaths: ReadonlyMap<string, DecodeFailure>,
    request: unknown,
  ): Promise<Validation> {
    const validation = new Validation();
    const ctx: Context = { input, failedPaths, request };
    try {
      await this.#validateObject(input, "", [], ctx, validation);
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      throw ValidationError.failed(error);
    }
    return validation;
  }

  async validateObject(
    object: InputObject, prefix: string, parentSegments: readonly string[], ctx: Context, validation: Validation,
  ): Promise<void> {
    return this.#validateObject(object, prefix, parentSegments, ctx, validation);
  }

  async #validateObject(
    object: InputObject, prefix: string, parentSegments: readonly string[], ctx: Context, validation: Validation,
  ): Promise<void> {
    for (const [declaredName, def] of this.#defs) {
      if (validation.errors.isFull()) return;
      if (def.hasItemSettings() && !def.isCollectionSchema()) {
        throw new Error(`the \`${declaredName}\` field has list entry settings but no \`each\` or \`each_value\` rules`);
      }
      const [name, rawValue] = this.#submittedFor(declaredName, def, object);
      const path = childPath(prefix, name);
      const declaredPath = childPath(prefix, declaredName);
      if (name !== declaredName) validation.submittedPaths.set(declaredPath, path);
      validation.rememberPresentation(path, def.presentation);

      const failure = ctx.failedPaths.get(path)
        ?? (name !== declaredName ? ctx.failedPaths.get(declaredPath) : undefined);
      const field = new Field({
        name: path, value: rawValue, input: ctx.input, object, key: name, scope: prefix,
        parentSegments, rules: this, presentation: def.presentation, request: ctx.request,
        messageOverride: undefined, fromType: false, failedPaths: ctx.failedPaths,
      });
      if (failure === "missing-or-null") {
        if (def.sometimes && !field.isPresent()) continue;
        await validateMatching(def.rules, def.nullable, field, validation, (rule) => rule.implicit);
        continue;
      }
      if (failure === "type-mismatch") {
        await validateMatching(def.rules, def.nullable, field, validation, (rule) => rule.isFormatOrType);
        continue;
      }
      if (def.sometimes && !field.isPresent()) continue;
      if (!await validateRules(def.rules, def.nullable, field, validation)) continue;
      if (!field.isPresent()) continue;
      if (rawValue === null && def.nullable) continue;

      const schema = def.resolvedSchema();
      if (schema === undefined || rawValue === undefined) continue;
      await validateRaw(
        schema, rawValue, path, [...parentSegments, name], def.presentation, def.itemPresentation,
        object, prefix, parentSegments, this, ctx, validation,
      );
    }
  }

  #submittedFor(declared: string, def: Definition, object: InputObject): [string, InputValue | undefined] {
    if (declared.includes(".")) {
      for (const candidate of def.names(declared)) {
        const found = this.resolveSubmitted(object, candidate);
        if (found !== undefined) return found;
      }
      return [declared, undefined];
    }
    const direct = def.submittedDirect(declared, object);
    return direct === undefined ? [declared, undefined] : direct;
  }

  #definition(name: string): [string, Definition] | undefined {
    const exact = this.#defs.get(name);
    if (exact !== undefined) return [name, exact];
    for (const [declared, def] of this.#defs) if (def.aliases.includes(name)) return [declared, def];
    return undefined;
  }

  /** `Rules::names`: every name of the field that `name` names, by its declared name or an alias. */
  namesOf(name: string): string[] {
    const found = this.#definition(name);
    return found === undefined ? [name] : found[1].names(found[0]);
  }

  primaryName(name: string): string {
    return this.#definition(name)?.[0] ?? name;
  }

  submittedAt(object: InputObject, path: string): InputValue | undefined {
    return this.resolveSubmitted(object, path)?.[1];
  }

  /**
   * `Rules::resolve_submitted`: resolves `path` through declared objects, lists and maps one
   * segment at a time, honoring aliases and never letting a literal dotted key shadow a
   * nested field. Returns the submitted path and value.
   */
  resolveSubmitted(object: InputObject, path: string): [string, InputValue] | undefined {
    const dot = path.indexOf(".");
    if (dot !== -1) {
      const head = path.slice(0, dot);
      const tail = path.slice(dot + 1);
      const found = this.#definition(head);
      if (found !== undefined) {
        const [declared, def] = found;
        const direct = def.submittedDirect(declared, object);
        if (direct === undefined) return undefined;
        const [headName, value] = direct;
        const schema = def.resolvedSchema();
        let resolved: [string, InputValue] | undefined;
        if (schema !== undefined) resolved = schemaResolve(schema, value, tail);
        else if (def.list) {
          const split = tail.indexOf(".");
          const index = split === -1 ? tail : tail.slice(0, split);
          const rest = split === -1 ? undefined : tail.slice(split + 1);
          const item = listItem(value, index);
          if (item === undefined) return undefined;
          if (rest === undefined) resolved = item;
          else {
            const inner = descend(item[1], rest.split("."));
            resolved = inner === undefined ? undefined : [`${item[0]}.${rest}`, inner];
          }
        } else {
          const inner = descend(value, tail.split("."));
          resolved = inner === undefined ? undefined : [tail, inner];
        }
        return resolved === undefined ? undefined : [`${headName}.${resolved[0]}`, resolved[1]];
      }
      const value = get(object, head);
      if (value === undefined) return undefined;
      const inner = descend(value, tail.split("."));
      return inner === undefined ? undefined : [path, inner];
    }
    const found = this.#definition(path);
    if (found !== undefined) return found[1].submittedDirect(found[0], object);
    const value = get(object, path);
    return value === undefined ? undefined : [path, value];
  }

  /** `Rules::label_for`. */
  labelFor(path: string): string | undefined {
    for (const [declared, def] of this.#defs) {
      for (const name of def.names(declared)) {
        if (path === name) return def.presentation.label;
        if (!path.startsWith(`${name}.`)) continue;
        const rest = path.slice(name.length + 1);
        const schema = def.resolvedSchema();
        const label = schema === undefined ? undefined : schemaLabel(schema, rest, def.itemPresentation.label);
        if (label !== undefined) return label;
      }
    }
    return undefined;
  }
}

function splitFirst(path: string): [string, string | undefined] {
  const dot = path.indexOf(".");
  return dot === -1 ? [path, undefined] : [path.slice(0, dot), path.slice(dot + 1)];
}

function schemaResolve(schema: Schema, value: InputValue, path: string): [string, InputValue] | undefined {
  switch (schema.t) {
    case "nullable": return value === null ? undefined : schemaResolve(schema.inner, value, path);
    case "object": return isObject(value) ? schema.rules.resolveSubmitted(value, path) : undefined;
    case "list": {
      const [index, tail] = splitFirst(path);
      const item = listItem(value, index);
      if (item === undefined) return undefined;
      if (tail === undefined) return item;
      const inner = schemaResolve(schema.inner, item[1], tail);
      return inner === undefined ? undefined : [`${item[0]}.${inner[0]}`, inner[1]];
    }
    case "map": {
      const [key, tail] = splitFirst(path);
      if (!isObject(value)) return undefined;
      const item = get(value, key);
      if (item === undefined) return undefined;
      if (tail === undefined) return [key, item];
      const inner = schemaResolve(schema.inner, item, tail);
      return inner === undefined ? undefined : [`${key}.${inner[0]}`, inner[1]];
    }
    case "and": return schemaResolve(schema.inner, value, path);
    case "values": {
      const inner = descend(value, path.split("."));
      return inner === undefined ? undefined : [path, inner];
    }
    case "password": return undefined;
  }
}

function schemaLabel(schema: Schema, path: string, itemLabel: string | undefined): string | undefined {
  switch (schema.t) {
    case "nullable": case "and": return schemaLabel(schema.inner, path, itemLabel);
    case "object": return schema.rules.labelFor(path);
    case "list": {
      const [index, child] = splitFirst(path);
      if (!isListIndex(index)) return undefined;
      return child === undefined ? itemLabel : schemaLabel(schema.inner, child, undefined);
    }
    case "map": {
      const [, child] = splitFirst(path);
      return child === undefined ? itemLabel : schemaLabel(schema.inner, child, undefined);
    }
    default: return undefined;
  }
}

export interface Context {
  input: InputObject;
  failedPaths: ReadonlyMap<string, DecodeFailure>;
  request: unknown;
}

/** `mod.rs` `Validation`. */
export class Validation {
  readonly errors = new InvalidInput();
  readonly stopped: string[] = [];
  readonly presentations = new Map<string, Presentation>();
  readonly submittedPaths = new Map<string, string>();

  rememberPresentation(path: string, presentation: Presentation): void {
    if (presentation.label !== undefined || presentation.invalid !== undefined) {
      this.presentations.set(path, presentation);
    }
  }

  /** `Validation::reject`: rejects a segment path with the `invalid` message, after the rules ran. */
  reject(segments: readonly string[]): void {
    const path = segments.join(".");
    const presentation = this.presentations.get(path) ?? DEFAULT_PRESENTATION;
    addError(this.errors, path, Message.rule("invalid").render(path, presentation, undefined));
  }

  /**
   * `Validation::merge_decode_errors`: decode errors for fields without rule errors and outside
   * stopped parents, worded with the field presentations gathered from the final rules.
   */
  mergeDecodeErrors(errors: ReadonlyArray<{ path: string[]; message: Message }>): void {
    for (const error of errors) {
      if (this.errors.isFull()) break;
      const field = error.path.length === 0 ? "input" : this.#submittedPath(error.path.join("."));
      const hasRuleErrors = this.errors.has(field);
      const stoppedParent = this.stopped.some((parent) => field.startsWith(`${parent}.`));
      if (hasRuleErrors || stoppedParent) continue;
      const presentation = this.presentations.get(field) ?? DEFAULT_PRESENTATION;
      addError(this.errors, field, error.message.render(field, presentation, undefined));
    }
  }

  #submittedPath(path: string): string {
    let submitted = "";
    for (const segment of path.split(".")) {
      if (submitted !== "") submitted += ".";
      submitted += segment;
      const alias = this.submittedPaths.get(submitted);
      if (alias !== undefined) submitted = alias;
    }
    return submitted;
  }
}

function addError(errors: InvalidInput, path: string, message: string): void {
  if (!errors.messages(path)?.includes(message)) errors.add(path, message);
}

function shapeMessage(value: InputValue): Message {
  return value === null ? Message.rule("required") : Message.rule("array").impliedByType();
}

function skipsOrdinaryRules(field: Field, nullable: boolean): boolean {
  if (!field.isPresent()) return true;
  if (nullable && field.value === null) return true;
  return typeof field.value === "string" && blank(field.value);
}

async function validateRules(rules: readonly Rule[], nullable: boolean, field: Field, validation: Validation): Promise<boolean> {
  return validateMatching(rules, nullable, field, validation, () => true);
}

/** `validate_matching_rules`: runs a field's rules in order; returns `false` when validation of the field stopped. */
async function validateMatching(
  rules: readonly Rule[],
  nullable: boolean,
  field: Field,
  validation: Validation,
  filter: (rule: Rule) => boolean,
): Promise<boolean> {
  const bail = rules.some((rule) => rule.isBail);
  for (const rule of rules) {
    if (!filter(rule)) continue;
    if (!rule.implicit && skipsOrdinaryRules(field, nullable)) continue;
    // A field that already failed isn't looked up in the database, so it gets one error.
    if (rule.queriesDatabase && validation.errors.has(field.name)) continue;
    const messages = await rule.failures(field);
    if (messages.length === 0) continue;
    for (const message of messages) addError(validation.errors, field.name, message);
    if (bail || rule.stopsOnFailure) {
      validation.stopped.push(field.name);
      return false;
    }
  }
  return true;
}

/** `Schema::validate_raw`: walks an untyped value against a schema. */
async function validateRaw(
  schema: Schema,
  value: InputValue,
  path: string,
  segments: readonly string[],
  presentation: Presentation,
  itemPresentation: Presentation | undefined,
  parentObject: InputObject,
  parentScope: string,
  parentSegments: readonly string[],
  parentRules: Rules,
  ctx: Context,
  validation: Validation,
): Promise<void> {
  const item = (isOption: boolean): Field => {
    void isOption;
    return new Field({
      name: path, value, input: ctx.input, object: parentObject, key: undefined, scope: parentScope,
      parentSegments, rules: parentRules, presentation, request: ctx.request,
      messageOverride: undefined, fromType: false, failedPaths: ctx.failedPaths,
    });
  };
  switch (schema.t) {
    case "nullable": {
      const inner = peelNullable(schema.inner);
      if (value === null) {
        if (inner.t === "values" || inner.t === "and") await validateRules(inner.rules, true, item(true), validation);
        return;
      }
      return validateRaw(inner, value, path, segments, presentation, itemPresentation, parentObject, parentScope,
        parentSegments, parentRules, ctx, validation);
    }
    case "object": {
      if (isObject(value)) {
        await schema.rules.validateObject(value, path, segments, ctx, validation);
      } else if (!validation.errors.has(path)) {
        addError(validation.errors, path, shapeMessage(value).render(path, presentation, undefined));
      }
      return;
    }
    case "list": case "map": {
      const entries = schema.t === "map" && isObject(value) ? Object.entries(value)
        : schema.t === "list" ? listEntries(value) : undefined;
      if (entries === undefined) {
        if (!validation.errors.has(path)) {
          addError(validation.errors, path, shapeMessage(value).render(path, presentation, undefined));
        }
        return;
      }
      const entryPresentation = itemPresentation ?? DEFAULT_PRESENTATION;
      for (const [key, entry] of entries) {
        if (validation.errors.isFull()) return;
        const entryPath = childPath(path, key);
        validation.rememberPresentation(entryPath, entryPresentation);
        await validateRaw(schema.inner, entry, entryPath, [...segments, key], entryPresentation, undefined,
          parentObject, parentScope, parentSegments, parentRules, ctx, validation);
      }
      return;
    }
    case "and": {
      if (!await validateRules(schema.rules, false, item(false), validation)) return;
      return validateRaw(schema.inner, value, path, segments, presentation, itemPresentation, parentObject,
        parentScope, parentSegments, parentRules, ctx, validation);
    }
    case "values":
      await validateRules(schema.rules, false, item(false), validation);
      return;
    case "password":
      await validateRules([Rule.passwordType()], false, item(false), validation);
      return;
  }
}

export { sortedListEntries, RuleError };
