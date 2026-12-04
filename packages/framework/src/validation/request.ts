/**
 * The request integration (`laravel-rust-http-0.1.4/src/validation/request.rs`, `mod.rs`
 * `Valid`): reading a request's input, `Request::validate`, and the `Valid<T>` extractor.
 */
import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import { NO_INPUT, type JsonMap, type RequestState } from "../http/state.ts";
import type { InputType } from "./declare.ts";
import { InvalidInputError, ValidationError } from "./errors.ts";
import { isObject, type InputObject, type InputValue } from "./input.ts";

/** `input.rs:MAX_NESTING`. */
const MAX_NESTING = 64;

/** `input.rs:key_segments`: `items[0][sku]` is `["items", "0", "sku"]`. */
function keySegments(key: string): string[] | undefined {
  const bracket = key.indexOf("[");
  if (bracket === -1) return [key];
  const segments = [key.slice(0, bracket)];
  let rest = key.slice(bracket);
  while (rest.startsWith("[")) {
    const end = rest.indexOf("]", 1);
    if (end === -1) break;
    if (segments.length > MAX_NESTING) return undefined;
    segments.push(rest.slice(1, end));
    rest = rest.slice(end + 1);
  }
  return segments;
}

function insert(target: { value: InputValue }, segment: string, rest: string[], value: InputValue): void {
  const [next, ...after] = rest;
  if (segment === "") {
    if (!Array.isArray(target.value)) target.value = [];
    const items = target.value;
    if (next === undefined) items.push(value);
    else {
      const item = { value: Object.create(null) as InputValue };
      insert(item, next, after, value);
      items.push(item.value);
    }
    return;
  }
  if (!isObject(target.value)) target.value = Object.create(null) as InputObject;
  const map = target.value;
  if (next === undefined) {
    map[segment] = value;
    return;
  }
  const child = { value: Object.hasOwn(map, segment) ? map[segment]! : null };
  insert(child, next, after, value);
  map[segment] = child.value;
}

/** `input.rs:parse_pairs`: form fields into nested input. A file is kept as a `File` value. */
export function parsePairs(pairs: Iterable<[string, InputValue | File]>): InputObject {
  const root = { value: Object.create(null) as InputValue };
  for (const [key, value] of pairs) {
    const segments = keySegments(key);
    const first = segments?.[0];
    if (segments === undefined || first === undefined || first === "") continue;
    insert(root, first, segments.slice(1), value as InputValue);
  }
  return root.value as InputObject;
}

/** `input.rs:parse_form`: a urlencoded string, such as a query string or a form body. */
export function parseForm(text: string): InputObject {
  return parsePairs(new URLSearchParams(text));
}

const bodyInputs = new WeakMap<Request, Promise<InputObject>>();

function stateOf(request: Request): RequestState | undefined {
  const state = Context.current()?.httpState();
  return state !== undefined && state.fetch === request ? state : undefined;
}

async function readBody(request: Request): Promise<InputObject> {
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  if (request.body === null) return Object.create(null) as InputObject;
  if (type.startsWith("application/json") || type.includes("+json")) {
    const text = await request.text();
    if (text === "") return Object.create(null) as InputObject;
    try {
      const value = JSON.parse(text) as InputValue;
      return isObject(value) ? value : (Object.create(null) as InputObject);
    } catch (error) {
      throw new HttpError(400, `Invalid JSON body: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (type.startsWith("application/x-www-form-urlencoded")) return parseForm(await request.text());
  if (type.startsWith("multipart/form-data")) {
    const form = await request.formData();
    return parsePairs(form.entries() as Iterable<[string, InputValue | File]>);
  }
  return Object.create(null) as InputObject;
}

/**
 * `Request::load_input`, then `input_tree`: the request's input, read once. The body is JSON,
 * a urlencoded form, or a multipart form (files are `File` values); the input transforms that
 * middleware registered (`TrimStrings`, `ConvertEmptyStringsToNull`) apply to it. Reading is
 * memoized, so calling this twice in a request reads the body once.
 *
 * Rust's `LimitBody` check and the `max_input_vars` cap are the router's concern and are not
 * applied here.
 */
export function requestInput(request: Request): Promise<InputObject> {
  let pending = bodyInputs.get(request);
  if (pending === undefined) {
    const state = stateOf(request);
    pending = readBody(request).then((body) => {
      if (state !== undefined) {
        for (const transform of state.transforms ?? []) transform(body as JsonMap);
      }
      const input = state !== undefined && state.input !== NO_INPUT
        ? { ...state.input, ...body } as InputObject
        : body;
      // `TrimStrings` replaces the empty slot before the body is read. The merged value is the
      // request's input, which a validation error flashes as the old input.
      if (state !== undefined) state.input = input as JsonMap;
      return input;
    });
    bodyInputs.set(request, pending);
  }
  return pending;
}

/** The outcome of {@link validateResult}: `Result<T, ValidationError>`. */
export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: ValidationError };

async function authorizeRequest(type: InputType<unknown>, request: Request): Promise<void> {
  const who = type.authorize;
  if (who === undefined) {
    throw new Error(
      "this input doesn't say who may submit it: declare `anyone`, `authenticated`, or an `authorize` function",
    );
  }
  switch (who.kind) {
    case "anyone": return;
    case "authenticated":
      // `auth::__authenticated`: a guest gets a `401` (or a login redirect). This port has no auth layer.
      throw new HttpError(401, "Unauthenticated.");
    case "function":
      if (!await who.check(request)) throw new HttpError(403, "This action is unauthorized.");
      return;
    case "policy":
      throw new Error(`\`authorize(${who.ability})\` needs the policy layer, which this port does not have`);
  }
}

/**
 * `Request::validate` as a `Result`: authorizes, reads the input, decodes it into the type and
 * runs the declared rules. Match `error.kind === "invalid"` to render the form yourself, or use
 * {@link validateRequest} to propagate the error with the standard responses.
 */
export async function validateResult<T>(request: Request, type: InputType<T>): Promise<ValidationResult<T>> {
  try {
    await authorizeRequest(type as InputType<unknown>, request);
    const input = await requestInput(request);
    return { ok: true, value: await type.validate(input, request) };
  } catch (error) {
    if (error instanceof ValidationError) return { ok: false, error };
    return { ok: false, error: ValidationError.failed(error) };
  }
}

/**
 * `request.validate::<T>().await?`: resolves to the validated, typed input. Invalid input
 * throws an {@link InvalidInputError}, which the response boundary renders: a `422` with
 * `{"message", "errors"}` for JSON and API requests. A `failed` error (a `403` from `authorize`,
 * or a check that couldn't run) is thrown as the error it holds.
 */
export async function validateRequest<T>(request: Request, type: InputType<T>): Promise<T> {
  const result = await validateResult(request, type);
  if (result.ok) return result.value;
  throw result.error.intoError();
}

/**
 * `Valid<T>`: wraps a handler so it receives the validated input, as the extractor does for a
 * handler's last argument. Invalid input never reaches the handler.
 *
 * ```ts
 * router.post("/users", valid(NewUser, (user) => json(user)));
 * ```
 */
export function valid<T, Params = Record<string, unknown>>(
  type: InputType<T>,
  handler: (input: T, request: Request, params: Params) => Response | Promise<Response>,
): (params: Params, request: Request) => Promise<Response> {
  return async (params, request) => handler(await validateRequest(request, type), request, params);
}

export { InvalidInputError };
