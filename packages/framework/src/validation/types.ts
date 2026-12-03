/**
 * Field types: the TypeScript stand-in for the Rust types a `#[derive(Validate)]` struct's
 * fields have. Rust decodes the request through `serde` into those types, and the decoder's
 * failures (`typed.rs`) become validation messages. TypeScript has no types at run time, so a
 * field names its type with `t.*` and {@link decode} does the same job, with the same messages.
 */
import { calendarStr, instantStr } from "./dates.ts";
import type { DecodeFailure } from "./field.ts";
import {
  childPath, isListIndex, isObject, parseBool, type InputObject, type InputValue,
} from "./input.ts";
import { Message } from "./messages.ts";
import { Decimal } from "./decimal.ts";
import * as text from "./text.ts";

export interface IntRange { name: string; min: bigint; max: bigint }

/** The structure a validated type exposes to its parents (`Validate::declared_rules`, `form`). */
export interface StructType {
  readonly fieldDecls: ReadonlyArray<DecodedField>;
  readonly denyUnknownFields: boolean;
}

export interface DecodedField {
  /** The TS key the decoded value is stored under (the Rust field name). */
  key: string;
  /** The submitted name, after serde's `rename` / `rename_all`. */
  name: string;
  aliases: readonly string[];
  type: Type | undefined;
  /** `#[serde(default)]`: a missing value decodes to the type's default. */
  hasDefault: boolean;
  transform: "lowercase" | "uppercase" | undefined;
}

export type Type =
  | { k: "string" | "bool" | "char" | "f32" | "f64" | "any" | "password" | "ip" | "ipv4" | "ipv6" | "uuid"
      | "ulid" | "date" | "timestamp" | "decimal" }
  | { k: "int"; range: IntRange; nonZero: boolean }
  | { k: "option" | "sometimes"; inner: Type }
  | { k: "vec" | "set"; item: Type }
  | { k: "map"; value: Type }
  | { k: "enum"; variants: readonly string[] }
  | { k: "struct"; struct: () => StructType };

const range = (name: string, bits: number, signed: boolean): IntRange => ({
  name,
  min: signed ? -(1n << BigInt(bits - 1)) : 0n,
  max: signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n,
});

/** The type constructors a field's `type` is built from. */
export const t = {
  string: (): Type => ({ k: "string" }),
  bool: (): Type => ({ k: "bool" }),
  char: (): Type => ({ k: "char" }),
  f32: (): Type => ({ k: "f32" }),
  f64: (): Type => ({ k: "f64" }),
  /** `serde_json::Value`: anything. */
  json: (): Type => ({ k: "any" }),
  /** `hash::Password`: a string of at most 72 bytes, kept out of old input. */
  password: (): Type => ({ k: "password" }),
  ip: (): Type => ({ k: "ip" }),
  ipv4: (): Type => ({ k: "ipv4" }),
  ipv6: (): Type => ({ k: "ipv6" }),
  uuid: (): Type => ({ k: "uuid" }),
  ulid: (): Type => ({ k: "ulid" }),
  date: (): Type => ({ k: "date" }),
  timestamp: (): Type => ({ k: "timestamp" }),
  decimal: (): Type => ({ k: "decimal" }),
  u8: (): Type => ({ k: "int", range: range("u8", 8, false), nonZero: false }),
  u16: (): Type => ({ k: "int", range: range("u16", 16, false), nonZero: false }),
  u32: (): Type => ({ k: "int", range: range("u32", 32, false), nonZero: false }),
  u64: (): Type => ({ k: "int", range: range("u64", 64, false), nonZero: false }),
  i8: (): Type => ({ k: "int", range: range("i8", 8, true), nonZero: false }),
  i16: (): Type => ({ k: "int", range: range("i16", 16, true), nonZero: false }),
  i32: (): Type => ({ k: "int", range: range("i32", 32, true), nonZero: false }),
  i64: (): Type => ({ k: "int", range: range("i64", 64, true), nonZero: false }),
  nonZeroU32: (): Type => ({ k: "int", range: range("u32", 32, false), nonZero: true }),
  /** `Option<T>`: null or missing decodes to `null`. */
  option: (inner: Type): Type => ({ k: "option", inner }),
  /** `Sometimes<T>`: a missing field decodes to `undefined` and skips all of its rules. */
  sometimes: (inner: Type): Type => ({ k: "sometimes", inner }),
  vec: (item: Type): Type => ({ k: "vec", item }),
  set: (item: Type): Type => ({ k: "set", item }),
  map: (value: Type): Type => ({ k: "map", value }),
  /** A unit-variant enum: the submitted text must be one of the variants. */
  enum: (variants: readonly string[]): Type => ({ k: "enum", variants }),
  /** A struct that derives `Validate`: another `input(...)`. */
  struct: (struct: StructType | (() => StructType)): Type => ({
    k: "struct",
    struct: typeof struct === "function" ? struct : () => struct,
  }),
};

export function unwrapOption(type: Type | undefined): [boolean, Type | undefined] {
  return type?.k === "option" ? [true, type.inner] : [false, type];
}

export function sometimesInner(type: Type | undefined): Type | undefined {
  return type?.k === "sometimes" ? type.inner : undefined;
}

/** `collection_item`: whether the type is a list (`Vec`, set) or a map, and its item type. */
export function collectionItem(type: Type | undefined): { keyed: boolean; item: Type } | undefined {
  if (type?.k === "vec" || type?.k === "set") return { keyed: false, item: type.item };
  if (type?.k === "map") return { keyed: true, item: type.value };
  return undefined;
}

// -- decoding ------------------------------------------------------------------------------

export interface DecodeError {
  path: string[];
  message: Message;
}

/** `typed.rs` `MAX_READINGS`: decoding stops reporting after this many failed fields. */
export const MAX_READINGS = 256;

interface DecodeState {
  errors: DecodeError[];
  failed: Map<string, DecodeFailure>;
}

export interface DecodeOutcome<T = unknown> {
  value: T | undefined;
  errors: DecodeError[];
  failedPaths: Map<string, DecodeFailure>;
}

/** The marker a missing `Sometimes` field decodes to. */
export const MISSING = undefined;

/**
 * `typed::decode_for_validation`: decodes `raw` into `struct`, collecting an error for each
 * field that doesn't fit its type. `value` is set only when nothing failed.
 */
export function decodeStruct<T = Record<string, unknown>>(struct: StructType, raw: InputObject): DecodeOutcome<T> {
  const state: DecodeState = { errors: [], failed: new Map() };
  const value = decodeObject(struct, raw, [], state);
  return { value: state.errors.length === 0 ? (value as T) : undefined, errors: state.errors, failedPaths: state.failed };
}

export function decodeValue<T = unknown>(type: Type, raw: InputValue | undefined): DecodeOutcome<T> {
  const state: DecodeState = { errors: [], failed: new Map() };
  const value = decode(type, raw, [], state);
  return { value: state.errors.length === 0 ? (value as T) : undefined, errors: state.errors, failedPaths: state.failed };
}

function fail(state: DecodeState, path: string[], message: Message, failure: DecodeFailure): undefined {
  if (state.errors.length >= MAX_READINGS) return undefined;
  state.errors.push({ path, message });
  state.failed.set(path.join("."), failure);
  return undefined;
}

const mismatch = (state: DecodeState, path: string[], message: Message): undefined =>
  fail(state, path, message, "type-mismatch");

function decodeObject(struct: StructType, raw: InputObject, path: string[], state: DecodeState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const known = new Set<string>();
  for (const field of struct.fieldDecls) {
    known.add(field.name);
    for (const alias of field.aliases) known.add(alias);
    const submittedName = [field.name, ...field.aliases].find((name) => Object.hasOwn(raw, name)) ?? field.name;
    const value = Object.hasOwn(raw, submittedName) ? raw[submittedName] : undefined;
    const fieldPath = [...path, submittedName];
    if (field.type === undefined) {
      if (value !== undefined) out[field.key] = value;
      continue;
    }
    if (value === undefined && field.hasDefault) {
      out[field.key] = defaultOf(field.type);
      continue;
    }
    out[field.key] = decode(field.type, value, fieldPath, state);
  }
  if (struct.denyUnknownFields) {
    for (const key of Object.keys(raw)) {
      if (!known.has(key)) mismatch(state, [...path, key], Message.rule("prohibited"));
    }
  }
  return out;
}

function defaultOf(type: Type): unknown {
  switch (type.k) {
    case "string": case "password": return "";
    case "bool": return false;
    case "int": case "f32": case "f64": return 0;
    case "vec": case "set": return [];
    case "map": return {};
    case "option": return null;
    default: return undefined;
  }
}

function required(state: DecodeState, path: string[]): undefined {
  return fail(state, path, Message.rule("required"), "missing-or-null");
}

function decode(type: Type, raw: InputValue | undefined, path: string[], state: DecodeState): unknown {
  if (type.k === "sometimes") {
    if (raw === undefined) return MISSING;
    return decode(type.inner, raw, path, state);
  }
  if (type.k === "option") {
    if (raw === undefined || raw === null) return null;
    return decode(type.inner, raw, path, state);
  }
  if (type.k === "any") return raw === undefined ? required(state, path) : raw;
  if (raw === undefined || raw === null) return required(state, path);

  switch (type.k) {
    case "string": return typeof raw === "string" ? raw : mismatch(state, path, Message.rule("string").impliedByType());
    case "password": {
      if (typeof raw !== "string") return mismatch(state, path, Message.rule("string").impliedByType());
      if (new TextEncoder().encode(raw).length > 72) {
        return mismatch(state, path, Message.rule("max_bytes").with("max", "72"));
      }
      return raw;
    }
    case "char": {
      if (typeof raw === "string" && [...raw].length === 1) return raw;
      return mismatch(state, path, Message.rule("character").impliedByType());
    }
    case "bool": {
      const value = parseBool(raw);
      return value ?? mismatch(state, path, Message.rule("boolean").impliedByType());
    }
    case "int": return decodeInt(type, raw, path, state);
    case "f32": case "f64": {
      let value: number | undefined;
      if (typeof raw === "number") value = raw;
      else if (typeof raw === "string" && raw.trim() !== "") {
        const n = Number(raw.trim());
        value = Number.isFinite(n) && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(raw.trim()) ? n : undefined;
      }
      if (value === undefined) return mismatch(state, path, Message.rule("numeric").impliedByType());
      if (!Number.isFinite(value)) return mismatch(state, path, Message.rule("finite").impliedByType());
      return value;
    }
    case "decimal": {
      const d = typeof raw === "string" || typeof raw === "number" ? Decimal.fromValue(raw) : undefined;
      return d !== undefined ? String(raw) : mismatch(state, path, Message.rule("invalid"));
    }
    case "enum": {
      if (typeof raw === "string" && type.variants.includes(raw)) return raw;
      return mismatch(state, path, Message.rule("selected").impliedByType());
    }
    case "ip": case "ipv4": case "ipv6": {
      const ok = typeof raw === "string" && (type.k === "ip" ? text.ip(raw) : type.k === "ipv4" ? text.ipv4(raw) : text.ipv6(raw));
      return ok ? raw : mismatch(state, path, Message.rule("invalid"));
    }
    case "uuid": return typeof raw === "string" && text.validUuid(raw, undefined) ? raw : mismatch(state, path, Message.rule("invalid"));
    case "ulid": return typeof raw === "string" && text.ulid(raw) ? raw : mismatch(state, path, Message.rule("invalid"));
    case "date": return typeof raw === "string" && calendarStr(raw) ? raw : mismatch(state, path, Message.rule("invalid"));
    case "timestamp": return typeof raw === "string" && instantStr(raw) ? raw : mismatch(state, path, Message.rule("invalid"));
    case "struct": {
      if (!isObject(raw)) return mismatch(state, path, Message.rule("array").impliedByType());
      return decodeObject(type.struct(), raw, path, state);
    }
    case "vec": case "set": {
      const entries = Array.isArray(raw) ? raw.map((item, index): [string, InputValue] => [String(index), item])
        : isObject(raw) && Object.keys(raw).every(isListIndex)
          ? Object.entries(raw).sort((a, b) => Number(a[0]) - Number(b[0]))
          : undefined;
      if (entries === undefined) return mismatch(state, path, Message.rule("array").impliedByType());
      const items: unknown[] = [];
      for (const [key, item] of entries) {
        if (state.errors.length >= MAX_READINGS) break;
        items.push(decode(type.item, item, [...path, key], state));
      }
      return items;
    }
    case "map": {
      if (!isObject(raw)) return mismatch(state, path, Message.rule("array").impliedByType());
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(raw)) {
        if (state.errors.length >= MAX_READINGS) break;
        out[key] = decode(type.value, item, [...path, key], state);
      }
      return out;
    }
  }
}

function decodeInt(type: Extract<Type, { k: "int" }>, raw: InputValue, path: string[], state: DecodeState): unknown {
  let parsed: bigint | undefined;
  let overflow = false;
  const { range: r } = type;
  const read = (text: string): void => {
    if (/^[+-]?[0-9]+$/.test(text)) {
      const n = BigInt(text);
      if (n < r.min || n > r.max) overflow = true;
      else parsed = n;
    }
  };
  if (typeof raw === "number") {
    if (Number.isInteger(raw)) read(String(BigInt(raw)));
  } else if (typeof raw === "string") {
    read(raw.trim());
  }
  if (overflow) {
    return mismatch(state, path, Message.rule("between").with("min", String(r.min)).with("max", String(r.max)).impliedByType());
  }
  if (parsed === undefined) return mismatch(state, path, Message.rule("integer").impliedByType());
  if (type.nonZero && parsed === 0n) return mismatch(state, path, Message.rule("invalid"));
  return r.max > BigInt(Number.MAX_SAFE_INTEGER) || r.min < BigInt(Number.MIN_SAFE_INTEGER)
    ? (parsed >= BigInt(Number.MIN_SAFE_INTEGER) && parsed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(parsed) : parsed)
    : Number(parsed);
}

export { childPath };
