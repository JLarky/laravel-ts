/**
 * Request input as validation sees it: the TypeScript stand-in for `http::input::InputValue`
 * (`laravel-rust-http-0.1.4/src/http/input.rs`). It is JSON-shaped.
 *
 * Two limits come from JavaScript, not from the port:
 * - An object orders integer-like keys first, so `{"b":1,"0":2}` iterates `0` before `b`. Rust's
 *   `IndexMap` keeps submission order.
 * - A JSON number does not remember whether it was written `1` or `1.0`, so `same_number`'s
 *   `is_f64` distinction (`numeric.rs:same_number`) collapses to `Number.isInteger`.
 */
export type InputValue = null | boolean | number | string | InputValue[] | InputObject;
export interface InputObject {
  [key: string]: InputValue;
}

export function isObject(value: unknown): value is InputObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function has(object: InputObject, key: string): boolean {
  return Object.hasOwn(object, key);
}

export function get(object: InputObject, key: string): InputValue | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/** `mod.rs:blank` — `trim_matches([' ', '\t', '\n', '\r', '\0', '\u{b}'])`. */
export function blank(value: string): boolean {
  return /^[ \t\n\r\0\v]*$/.test(value);
}

/** `presence.rs:raw_filled`. */
export function rawFilled(value: InputValue | undefined): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return !blank(value);
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return true;
}

export function parseBoolStr(text: string): boolean | undefined {
  if (text === "1" || text === "true" || text === "on" || text === "yes") return true;
  if (text === "0" || text === "false" || text === "off" || text === "no") return false;
  return undefined;
}

/** `presence.rs:parse_bool`. */
export function parseBool(value: InputValue | undefined): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value === "string") return parseBoolStr(value);
  return undefined;
}

/**
 * `messages.rs:float_text`: a float written as text with fourteen significant digits, in
 * scientific notation outside `1e-4..1e14`.
 */
export function floatText(value: number): string {
  if (!Number.isFinite(value)) return Number.isNaN(value) || value > 0 ? "INF" : "-INF";
  const scientific = value.toExponential(13);
  const [mantissaText, exponentText] = scientific.split("e") as [string, string];
  const exponent = Number(exponentText);
  if (exponent < -4 || exponent >= 14) {
    let mantissa = mantissaText.replace(/0+$/, "").replace(/\.$/, "");
    const fraction = mantissa.includes(".") ? "" : ".0";
    const sign = exponent < 0 ? "-" : "+";
    return `${mantissa}${fraction}E${sign}${Math.abs(exponent)}`;
  }
  const places = 13 - exponent;
  const fixed = value.toFixed(places);
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

/** `messages.rs:display_value`. */
export function displayValue(value: InputValue): string {
  if (value === null) return "empty";
  if (Array.isArray(value) || isObject(value)) return "array";
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return String(value);
  return Number.isInteger(value) ? String(value) : floatText(value);
}

/** `text.rs:raw_scalar_text`. */
export function rawScalarText(value: InputValue): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : floatText(value);
  if (typeof value === "boolean") return value ? "1" : "";
  if (value === null) return "";
  return undefined;
}

/** `decoded.rs:raw_strict_eq`. */
export function rawStrictEq(left: InputValue | undefined, right: InputValue | undefined): boolean {
  if (left === null && right === null) return true;
  if (typeof left === "boolean" && typeof right === "boolean") return left === right;
  if (typeof left === "number" && typeof right === "number") return left === right;
  if (typeof left === "string" && typeof right === "string") return left === right;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => rawStrictEq(item, right[index]));
  }
  if (isObject(left) && isObject(right)) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length
      && keys.every((key) => has(right, key) && rawStrictEq(left[key], right[key]));
  }
  return false;
}

/** `mod.rs:is_list_index`: a canonical base-10 non-negative index, with no leading zeros or sign. */
export function isListIndex(key: string): boolean {
  return key === "0" || /^[1-9][0-9]*$/.test(key) && Number.isSafeInteger(Number(key));
}

/** `mod.rs:list_entries`: an array, or an object whose keys are all list indexes, in submitted order. */
export function listEntries(value: InputValue | undefined): Array<[string, InputValue]> | undefined {
  if (Array.isArray(value)) return value.map((item, index) => [String(index), item]);
  if (isObject(value) && Object.keys(value).every(isListIndex)) return Object.entries(value);
  return undefined;
}

/** `mod.rs:sorted_list_entries`. */
export function sortedListEntries(value: InputValue | undefined): Array<[string, InputValue]> | undefined {
  const entries = listEntries(value);
  if (entries === undefined || Array.isArray(value)) return entries;
  return [...entries].sort((a, b) => Number(a[0]) - Number(b[0]));
}

/** `mod.rs:list_item`: the `index`-th element of a list, with its submitted key. */
export function listItem(value: InputValue | undefined, index: string): [string, InputValue] | undefined {
  if (!isListIndex(index)) return undefined;
  const position = Number(index);
  if (Array.isArray(value)) {
    return position < value.length ? [index, value[position]!] : undefined;
  }
  if (isObject(value) && Object.keys(value).every(isListIndex)) {
    const entries = Object.entries(value).sort((a, b) => Number(a[0]) - Number(b[0]));
    return entries[position];
  }
  return undefined;
}

/** `input.rs:descend_input`: follow dotted segments through objects and arrays. */
export function descend(value: InputValue | undefined, segments: Iterable<string>): InputValue | undefined {
  let current = value;
  for (const segment of segments) {
    if (isObject(current)) {
      current = get(current, segment);
    } else if (Array.isArray(current) && isListIndex(segment)) {
      current = current[Number(segment)];
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}

export function childPath(prefix: string, name: string): string {
  return prefix === "" ? name : `${prefix}.${name}`;
}

/** `Str::snake` (laravel-rust-core `str/mod.rs`, which follows PHP's `Str::snake`). */
export function snake(value: string): string {
  if (/^[a-z]+$/.test(value)) return value;
  const words = value.replace(/(^|\s)([a-z])/g, (_, space: string, letter: string) => space + letter.toUpperCase());
  return words.replace(/\s+/g, "").replace(/(.)(?=[A-Z])/gsu, "$1_").toLowerCase();
}
