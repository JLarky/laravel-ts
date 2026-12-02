import type { Middleware, Next } from "../pipeline.ts";
import { transformInput, type JsonMap, type JsonValue } from "../state.ts";
import type { RequestState } from "../state.ts";

/**
 * Fields Rust's `TrimStrings::default` always leaves alone (`input.rs` `PASSWORD_FIELDS`).
 * `except` adds more exact dot-paths, such as `address.line_1`.
 */
const PASSWORD_FIELDS = ["password", "password_confirmation", "current_password"];

type Setter = (next: JsonValue) => void;

function isTrimChar(char: string): boolean {
  return char === "\0" || char.trim() === "";
}

/** `trim_matches` of whitespace or NUL. Returns the same string when nothing is trimmed. */
function trimEnds(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isTrimChar(value[start])) start += 1;
  while (end > start && isTrimChar(value[end - 1])) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function walk(value: JsonValue, path: string, visit: (path: string, value: string, set: Setter) => void): void {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      const child = `${path}.${index}`;
      if (typeof item === "string") visit(child, item, (next) => { value[index] = next; });
      else walk(item, child, visit);
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const key of Object.keys(value)) {
    const item = value[key];
    const child = `${path}.${key}`;
    if (typeof item === "string") visit(child, item, (next) => { value[key] = next; });
    else walk(item, child, visit);
  }
}

function eachString(input: JsonMap, visit: (path: string, value: string, set: Setter) => void): void {
  for (const key of Object.keys(input)) {
    const value = input[key];
    if (typeof value === "string") visit(key, value, (next) => { input[key] = next; });
    else walk(value, key, visit);
  }
}

/**
 * `TrimStrings`. Registers a transform; it does not read the body. On a GET the input map is
 * empty, so the transform is a no-op that still runs and is stored for a later read. Password
 * fields, and any path passed to {@link TrimStrings.except}, are left as they are.
 *
 * The transform is one function per middleware value, created when the stack is built, and the
 * same function is registered on every request — as Rust registers the middleware's `transform`
 * fn item, not a fresh closure per request.
 */
export class TrimStrings implements Middleware {
  readonly name = "TrimStrings";
  readonly except: readonly string[];

  constructor(except: readonly string[] = []) {
    this.except = [...PASSWORD_FIELDS, ...except];
  }

  static except(fields: readonly string[]): TrimStrings {
    return new TrimStrings(fields);
  }

  readonly transform = (input: JsonMap): void => {
    const except = this.except;
    eachString(input, (path, value, set) => {
      if (except.includes(path)) return;
      const trimmed = trimEnds(value);
      if (trimmed.length !== value.length) set(trimmed);
    });
  };

  async handle(request: RequestState, next: Next): Promise<Response> {
    transformInput(request, this.transform);
    return next(request);
  }
}

/**
 * `ConvertEmptyStringsToNull`. Runs after `TrimStrings`, so a field of only whitespace becomes
 * `null` once trimmed. Like `TrimStrings`, it transforms when input is read and does not fetch
 * the body itself. On a GET it still registers the transform against the empty input map.
 */
export class ConvertEmptyStringsToNull implements Middleware {
  readonly name = "ConvertEmptyStringsToNull";
  readonly except: readonly string[];

  constructor(except: readonly string[] = []) {
    this.except = [...except];
  }

  static except(fields: readonly string[]): ConvertEmptyStringsToNull {
    return new ConvertEmptyStringsToNull(fields);
  }

  readonly transform = (input: JsonMap): void => {
    const except = this.except;
    eachString(input, (path, value, set) => {
      if (value === "" && !except.includes(path)) set(null);
    });
  };

  async handle(request: RequestState, next: Next): Promise<Response> {
    transformInput(request, this.transform);
    return next(request);
  }
}
