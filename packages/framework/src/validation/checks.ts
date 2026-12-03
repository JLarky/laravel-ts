/**
 * The checks the built-in rules run (`presence.rs`, `text.rs`, `numeric.rs`, `collections.rs`,
 * `dates.rs`, `files.rs`). Each takes the {@link Field} and returns the failure's
 * {@link Message}, or `undefined` when the value passes.
 *
 * The Rust checks read the field's decoded value, which for submitted input is the raw value;
 * here the raw value is the only one, so `Decoded::Raw(x)` is `field.value`.
 */
import { Decimal, Num } from "./decimal.ts";
import {
  calendarStr, compareTemporal, formatted, instantStr, todayDays, validTimezone,
  type Temporal,
} from "./dates.ts";
import type { Field } from "./field.ts";
import {
  blank, displayValue, floatText, isObject, parseBool, rawFilled, rawScalarText, rawStrictEq,
  type InputValue,
} from "./input.ts";
import { Message } from "./messages.ts";
import * as text from "./text.ts";

type Check = Message | undefined;

// -- presence.rs ---------------------------------------------------------------------------

export const present = (field: Field): boolean => field.isPresent();
export const missing = (field: Field): boolean => !field.isPresent();
export const filled = (field: Field): boolean => field.isFilled();
export const empty = (field: Field): boolean => !field.isFilled();
export const accepted = (field: Field): boolean => decodedAccepted(field.value, field.isPresent());
export const declined = (field: Field): boolean => decodedDeclined(field.value, field.isPresent());
export const decodedAccepted = (value: InputValue | undefined, isPresent: boolean): boolean =>
  isPresent && parseBool(value) === true;
export const decodedDeclined = (value: InputValue | undefined, isPresent: boolean): boolean =>
  isPresent && parseBool(value) === false;

export function expect(field: Field, rule: string, valid: (field: Field) => boolean): Check {
  return valid(field) ? undefined : Message.rule(rule);
}

export function filledWhenPresent(field: Field): Check {
  return !field.isPresent() || field.isFilled() ? undefined : Message.rule("filled");
}

function labels(field: Field, others: readonly string[]): string {
  return others.map((other) => field.otherLabel(other)).join(" / ");
}

export const anyFilled = (field: Field, others: readonly string[]): boolean =>
  others.some((other) => field.otherIsFilled(other));
export const allFilled = (field: Field, others: readonly string[]): boolean =>
  others.every((other) => field.otherIsFilled(other));
export const anyEmpty = (field: Field, others: readonly string[]): boolean => !allFilled(field, others);
export const allEmpty = (field: Field, others: readonly string[]): boolean => !anyFilled(field, others);
export const anyPresent = (field: Field, others: readonly string[]): boolean =>
  others.some((other) => field.otherIsPresent(other));
export const allPresent = (field: Field, others: readonly string[]): boolean =>
  others.every((other) => field.otherIsPresent(other));

export function prohibits(field: Field, others: readonly string[]): Check {
  return field.isFilled() && anyFilled(field, others)
    ? Message.rule("prohibits").with("other", labels(field, others))
    : undefined;
}

export function withOthers(
  field: Field,
  rule: string,
  others: readonly string[],
  active: (field: Field, others: readonly string[]) => boolean,
  valid: (field: Field) => boolean,
): Check {
  return active(field, others) && !valid(field)
    ? Message.rule(rule).with("values", labels(field, others))
    : undefined;
}

/** `decoded.rs:raw_matches_condition`, and `Missing` for a field the input lacks. */
export function matchesCondition(actual: InputValue | undefined, expected: InputValue): boolean {
  if (actual === undefined) return expected === null;
  if (typeof expected === "boolean") return parseBool(actual) === expected;
  if (typeof expected === "number") {
    const wanted = Decimal.parse(String(expected));
    const got = Decimal.fromValue(actual);
    return wanted !== undefined && got !== undefined && got.equals(wanted);
  }
  if (expected === null) return actual === null;
  if (typeof expected === "string") return actual === expected;
  return rawStrictEq(actual, expected);
}

function displayForMessage(field: Field, other: string): string {
  const raw = field.get(other);
  return raw === undefined ? "empty" : displayValue(raw);
}

function equalsFailure(field: Field, rule: string, other: string, value: InputValue, valid: boolean): Check {
  const actual = field.get(other);
  return matchesCondition(actual, value) && !valid
    ? Message.rule(rule).with("other", field.otherLabel(other)).with("value", displayForMessage(field, other))
    : undefined;
}

export function requiredIf(field: Field, other: string, value: InputValue): Check {
  if (field.isFilled() || !field.otherIsPresent(other)) return undefined;
  return equalsFailure(field, "required_if", other, value, false);
}

export function ifEquals(
  field: Field,
  rule: string,
  other: string,
  value: InputValue,
  valid: (field: Field) => boolean,
): Check {
  return equalsFailure(field, rule, other, value, valid(field));
}

export function unlessEquals(
  field: Field,
  rule: string,
  parameter: string,
  other: string,
  value: InputValue,
  valid: (field: Field) => boolean,
): Check {
  return !matchesCondition(field.get(other), value) && !valid(field)
    ? Message.rule(rule).with("other", field.otherLabel(other)).with(parameter, displayValue(value))
    : undefined;
}

export function whenOther(
  field: Field,
  rule: string,
  other: string,
  active: (value: InputValue | undefined, present: boolean) => boolean,
  valid: (field: Field) => boolean,
): Check {
  return active(field.get(other), field.otherIsPresent(other)) && !valid(field)
    ? Message.rule(rule).with("other", field.otherLabel(other))
    : undefined;
}

// -- text.rs -------------------------------------------------------------------------------

const textOf = (value: InputValue | undefined): string | undefined =>
  typeof value === "string" ? value : undefined;

const numericOrText = (value: InputValue | undefined): string | undefined => {
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : floatText(value);
  return textOf(value);
};

export function minLength(field: Field, min: number): Check {
  const value = textOf(field.value);
  if (value === undefined) return Message.rule("string").impliedByType();
  return [...value].length < min ? Message.rule("min_length").with("min", String(min)) : undefined;
}

export function maxLength(field: Field, max: number): Check {
  const value = textOf(field.value);
  if (value === undefined) return Message.rule("string").impliedByType();
  return [...value].length > max ? Message.rule("max_length").with("max", String(max)) : undefined;
}

export function string(field: Field, rule: string, valid: (text: string) => boolean): Check {
  const value = textOf(field.value);
  return value !== undefined && valid(value) ? undefined : Message.rule(rule);
}

export function stringOrNumber(field: Field, rule: string, valid: (text: string) => boolean): Check {
  const value = numericOrText(field.value);
  return value !== undefined && valid(value) ? undefined : Message.rule(rule);
}

/** `text.rs:string_type`: null is left to decoding. */
export function stringType(field: Field): Check {
  const raw = field.value;
  if (raw === undefined) return undefined;
  return raw !== null && typeof raw !== "string" ? Message.rule("string") : undefined;
}

export const MAX_PASSWORD_BYTES = 72;

export function password(field: Field): Check {
  const value = textOf(field.value);
  return value !== undefined && new TextEncoder().encode(value).length > MAX_PASSWORD_BYTES
    ? Message.rule("max_bytes").with("max", String(MAX_PASSWORD_BYTES))
    : undefined;
}

export function json(field: Field): Check {
  const raw = field.value;
  const value = raw === undefined ? undefined : rawScalarText(raw);
  return value !== undefined && text.validJson(value) ? undefined : Message.rule("json");
}

function digitCount(field: Field): number | undefined {
  const value = numericOrText(field.value);
  return value !== undefined && /^[0-9]*$/.test(value) ? value.length : undefined;
}

export function digits(field: Field, count: number): Check {
  return digitCount(field) === count ? undefined : Message.rule("digits").with("digits", String(count));
}

export function digitsBetween(field: Field, min: number, max: number): Check {
  const n = digitCount(field);
  return n !== undefined && n >= min && n <= max
    ? undefined
    : Message.rule("digits_between").with("min", String(min)).with("max", String(max));
}

export function minDigits(field: Field, min: number): Check {
  const n = digitCount(field);
  return n === undefined || n < min ? Message.rule("min_digits").with("min", String(min)) : undefined;
}

export function maxDigits(field: Field, max: number): Check {
  const n = digitCount(field);
  return n === undefined || n > max ? Message.rule("max_digits").with("max", String(max)) : undefined;
}

function choice(field: Field, values: readonly string[]): boolean {
  const raw = field.value;
  if (raw === undefined) return false;
  const scalar = rawScalarText(raw);
  return values.some((expected) => scalar === expected);
}

export function oneOf(field: Field, values: readonly string[]): Check {
  return choice(field, values) ? undefined : Message.rule("one_of").with("values", values.join(", "));
}

export function notOneOf(field: Field, values: readonly string[]): Check {
  return choice(field, values) ? Message.rule("not_one_of").with("values", values.join(", ")) : undefined;
}

function affix(
  field: Field,
  rule: string,
  values: readonly string[],
  expected: boolean,
  matches: (text: string, value: string) => boolean,
): Check {
  const value = numericOrText(field.value);
  const valid = value !== undefined
    && values.filter((v) => v !== "").some((v) => matches(value, v)) === expected;
  return valid ? undefined : Message.rule(rule).with("values", values.join(", "));
}

export const prefix = (field: Field, rule: string, values: readonly string[], expected: boolean): Check =>
  affix(field, rule, values, expected, (t, v) => t.startsWith(v));
export const suffix = (field: Field, rule: string, values: readonly string[], expected: boolean): Check =>
  affix(field, rule, values, expected, (t, v) => t.endsWith(v));

function sameAsOther(field: Field, other: string): boolean {
  const left = field.isPresent() ? field.value : null;
  const right = field.otherIsPresent(other) ? field.get(other) : null;
  const l = typeof left === "number" ? Decimal.parse(String(left)) : undefined;
  const r = typeof right === "number" ? Decimal.parse(String(right)) : undefined;
  if (l !== undefined && r !== undefined) return l.equals(r);
  return rawStrictEq(left, right);
}

export function same(field: Field, other: string): Check {
  return sameAsOther(field, other) ? undefined : Message.rule("same").with("other", field.otherLabel(other));
}

export function different(field: Field, other: string): Check {
  if (!field.otherIsPresent(other)) return undefined;
  return sameAsOther(field, other) ? Message.rule("different").with("other", field.otherLabel(other)) : undefined;
}

export function confirmed(field: Field): Check {
  if (!field.isPresent()) return Message.rule("confirmed");
  const confirmation = field.confirmation();
  if (confirmation === undefined) return field.value === null ? undefined : Message.rule("confirmed");
  return rawStrictEq(field.value, confirmation) ? undefined : Message.rule("confirmed");
}

// -- numeric.rs ----------------------------------------------------------------------------

export function decimalRule(field: Field, min: number, max: number | undefined): Check {
  const raw = field.value;
  let value: string | undefined;
  if (typeof raw === "string") value = raw;
  else if (typeof raw === "number") value = String(raw);
  let valid = false;
  if (value !== undefined && Decimal.parse(value) !== undefined) {
    const unsigned = value.replace(/^[+-]/, "");
    const dot = unsigned.indexOf(".");
    const integer = dot === -1 ? unsigned : unsigned.slice(0, dot);
    const fraction = dot === -1 ? "" : unsigned.slice(dot + 1);
    valid = /^[0-9]*$/.test(integer + fraction) && fraction.length >= min && fraction.length <= (max ?? min);
  }
  if (valid) return undefined;
  const places = max === undefined ? String(min) : `${min}-${max}`;
  return Message.rule("decimal").with("decimal", places);
}

export function multipleOf(field: Field, divisor: Num): Check {
  const value = Decimal.fromValue(field.value);
  const valid = value !== undefined && divisor.decimal !== undefined && value.multipleOf(divisor.decimal);
  return valid ? undefined : Message.rule("multiple_of").with("value", divisor.text);
}

function numeric(field: Field, check: (value: Decimal) => Check): Check {
  const value = Decimal.fromValue(field.value);
  return value === undefined ? Message.rule("numeric").impliedByType() : check(value);
}

const atLeast = (value: Decimal, bound: Num): boolean => bound.decimal !== undefined && value.compare(bound.decimal) >= 0;
const atMost = (value: Decimal, bound: Num): boolean => bound.decimal !== undefined && value.compare(bound.decimal) <= 0;

export const minValue = (field: Field, min: Num): Check =>
  numeric(field, (value) => (atLeast(value, min) ? undefined : Message.rule("min_value").with("min", min.text)));
export const maxValue = (field: Field, max: Num): Check =>
  numeric(field, (value) => (atMost(value, max) ? undefined : Message.rule("max_value").with("max", max.text)));
export const between = (field: Field, min: Num, max: Num): Check =>
  numeric(field, (value) =>
    atLeast(value, min) && atMost(value, max)
      ? undefined
      : Message.rule("between").with("min", min.text).with("max", max.text));

export function compare(field: Field, other: string, rule: string, expected: (order: number) => boolean): Check {
  return numeric(field, (value) => {
    const reference = field.get(other);
    const number = field.otherIsPresent(other) ? Decimal.fromValue(reference) : undefined;
    const order = number === undefined ? undefined : value.compare(number);
    if (order !== undefined && expected(order)) return undefined;
    const label = field.otherLabel(other);
    let display = label;
    if (number !== undefined) {
      if (typeof reference === "string") display = reference.trim();
      else if (typeof reference === "number") display = displayValue(reference);
    }
    return Message.rule(rule).with("value", display).with("other", label);
  });
}

// -- collections.rs ------------------------------------------------------------------------

function itemCount(value: InputValue | undefined): number | undefined {
  if (Array.isArray(value)) return value.length;
  if (isObject(value)) return Object.keys(value).length;
  return undefined;
}

export function minItems(field: Field, min: number): Check {
  const n = itemCount(field.value);
  if (n === undefined) return Message.rule("array").impliedByType();
  return n < min ? Message.rule("min_items").with("min", String(min)) : undefined;
}

export function maxItems(field: Field, max: number): Check {
  const n = itemCount(field.value);
  if (n === undefined) return Message.rule("array").impliedByType();
  return n > max ? Message.rule("max_items").with("max", String(max)) : undefined;
}

function isList(value: InputValue | undefined): boolean {
  if (Array.isArray(value)) return true;
  return isObject(value) && Object.keys(value).every((key, index) => key === String(index));
}

export const list = (field: Field): Check => (isList(field.value) ? undefined : Message.rule("list"));

function collectionKeys(value: InputValue | undefined): string[] | undefined {
  if (Array.isArray(value)) return value.map((_, index) => String(index));
  if (isObject(value)) return Object.keys(value);
  return undefined;
}

export function allowedKeys(field: Field, keys: readonly string[]): Check {
  const failure = (unexpected: readonly string[]): Message =>
    Message.rule("allowed_keys").with("values", keys.join(", ")).with("unexpected", unexpected.join(", "));
  const submitted = collectionKeys(field.value);
  if (submitted === undefined) return failure([]);
  const unexpected = submitted.filter((key) => !keys.includes(key));
  return unexpected.length > 0 ? failure(unexpected) : undefined;
}

export function requiredKeys(field: Field, keys: readonly string[]): Check {
  const submitted = collectionKeys(field.value);
  return submitted === undefined || !keys.every((key) => submitted.includes(key))
    ? Message.rule("required_keys").with("values", keys.join(", "))
    : undefined;
}

const isCollection = (value: InputValue | undefined): value is InputValue[] | { [key: string]: InputValue } =>
  Array.isArray(value) || isObject(value);

const members = (value: InputValue[] | { [key: string]: InputValue }): InputValue[] =>
  Array.isArray(value) ? value : Object.values(value);

export function contains(field: Field, values: readonly InputValue[]): Check {
  const value = field.value;
  const holdsAll = isCollection(value)
    && values.every((expected) => members(value).some((item) => rawStrictEq(item, expected)));
  return holdsAll ? undefined : Message.rule("contains");
}

export function doesntContain(field: Field, values: readonly InputValue[]): Check {
  const value = field.value;
  const holdsAny = !isCollection(value)
    || values.some((expected) => members(value).some((item) => rawStrictEq(item, expected)));
  return holdsAny
    ? Message.rule("doesnt_contain").with("values", values.map(displayValue).join(", "))
    : undefined;
}

function distinctKey(value: InputValue): string {
  if (typeof value === "number") {
    return `n:${Decimal.parse(String(value))?.compare(Decimal.parse("0")!) === 0 ? "0" : String(value)}`;
  }
  if (Array.isArray(value)) return `a:[${value.map(distinctKey).join(",")}]`;
  if (isObject(value)) {
    return `o:{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${distinctKey(value[k]!)}`).join(",")}}`;
  }
  return `${typeof value}:${JSON.stringify(value)}`;
}

export function distinct(field: Field): Check {
  const value = field.value;
  if (!isCollection(value)) return Message.rule("array");
  const seen = new Set<string>();
  for (const item of members(value)) {
    const key = distinctKey(item);
    if (seen.has(key)) return Message.rule("distinct");
    seen.add(key);
  }
  return undefined;
}

// -- dates.rs ------------------------------------------------------------------------------

function parseTemporal(value: InputValue | undefined): Temporal | undefined {
  if (typeof value !== "string") return undefined;
  return calendarStr(value) ?? instantStr(value);
}

export function date(field: Field): Check {
  return typeof field.value === "string" && calendarStr(field.value) ? undefined : Message.rule("date");
}

export function datetime(field: Field): Check {
  return typeof field.value === "string" && instantStr(field.value) ? undefined : Message.rule("datetime");
}

export function timezone(field: Field): Check {
  return typeof field.value === "string" && validTimezone(field.value) ? undefined : Message.rule("timezone");
}

export function dateFormat(field: Field, formats: readonly string[]): Check {
  const value = field.value;
  const ok = typeof value === "string" && formats.some((format) => formatted(format, value) === undefined);
  return ok ? undefined : Message.rule("date_format").with("format", formats.join(", "));
}

export function compareDate(field: Field, other: string, rule: string, expected: (order: number) => boolean): Check {
  const value = parseTemporal(field.value);
  if (value === undefined) return Message.rule("date").impliedByType();
  const reference = field.otherIsPresent(other) ? parseTemporal(field.get(other)) : undefined;
  const order = reference === undefined ? undefined : compareTemporal(value, reference);
  if (order !== undefined && expected(order)) return undefined;
  const label = field.otherLabel(other);
  return Message.rule(rule).with("date", label).with("other", label);
}

export function againstToday(field: Field, rule: string, expected: (order: number) => boolean): Check {
  const value = parseTemporal(field.value);
  if (value === undefined) return Message.rule("date").impliedByType();
  const days = value.kind === "calendar" ? value.days : Number(value.nanos / 86_400_000_000_000n);
  const day = value.kind === "instant" && value.nanos < 0n && value.nanos % 86_400_000_000_000n !== 0n ? days - 1 : days;
  return expected(Math.sign(day - todayDays())) ? undefined : Message.rule(rule);
}

// -- files.rs ------------------------------------------------------------------------------

/**
 * `files.rs`: a submitted file is a Fetch `File`. This port's HTTP layer does not parse
 * multipart bodies, so these checks only run on input a caller built (or a future multipart
 * reader supplies) with `File` values.
 */
interface UploadedFileLike {
  name: string;
  size: number;
  type: string;
}

function asFile(value: unknown): UploadedFileLike | undefined {
  return typeof File !== "undefined" && value instanceof File ? value : undefined;
}

function extension(file: UploadedFileLike): string | undefined {
  const dot = file.name.lastIndexOf(".");
  return dot > 0 ? file.name.slice(dot + 1).toLowerCase() : undefined;
}

function everyFile(field: Field, failure: Message, valid: (file: UploadedFileLike) => boolean): Check {
  const value = field.value as unknown;
  const one = asFile(value);
  let passes: boolean;
  if (one) passes = valid(one);
  else if (Array.isArray(value)) passes = value.length > 0 && value.every((item) => { const f = asFile(item); return f !== undefined && valid(f); });
  else passes = false;
  return passes ? undefined : failure;
}

const IMAGES = ["jpg", "png", "gif", "bmp", "webp"];
const normalize = (value: string): string => (value.toLowerCase() === "jpeg" ? "jpg" : value.toLowerCase());

export const file = (field: Field): Check => everyFile(field, Message.rule("file"), () => true);
export const image = (field: Field): Check =>
  everyFile(field, Message.rule("image"), (f) => IMAGES.includes(extension(f) ?? ""));
export const mimes = (field: Field, types: readonly string[]): Check =>
  everyFile(field, Message.rule("mimes").with("values", types.join(", ")), (f) =>
    types.some((kind) => {
      if (!kind.includes("/")) return extension(f) !== undefined && normalize(kind) === normalize(extension(f)!);
      if (kind.endsWith("/*")) return f.type.split("/")[0]?.toLowerCase() === kind.slice(0, -2).toLowerCase();
      return kind.toLowerCase() === f.type.toLowerCase();
    }));
export const extensions = (field: Field, list: readonly string[]): Check =>
  everyFile(field, Message.rule("extensions").with("values", list.join(", ")), (f) =>
    list.some((e) => e.toLowerCase() === extension(f)));
export const minKilobytes = (field: Field, min: number): Check =>
  everyFile(field, Message.rule("min_kilobytes").with("min", String(min)), (f) => f.size >= min * 1024);
export const maxKilobytes = (field: Field, max: number): Check =>
  everyFile(field, Message.rule("max_kilobytes").with("max", String(max)), (f) => f.size <= max * 1024);

export { blank, rawFilled };
