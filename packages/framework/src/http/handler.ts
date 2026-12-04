import { Model, cloneModel } from "../db/model.ts";
import { Context } from "../foundation/context.ts";
import {
  HttpError,
  PENDING_ERROR,
  PENDING_FILE,
  PENDING_STORAGE,
  pendingError,
  renderError,
} from "./response.ts";
import type { RequestState } from "./state.ts";

/**
 * One route parameter as `routing/model.rs` `__Parameter` sees it. `field` is set for
 * `{post:slug}`; the chirper routes name no field.
 */
interface Parameter {
  name: string;
  value: string;
  field: string | undefined;
}

interface Binding {
  resolveRouteBinding(value: string): Promise<unknown>;
}

interface Memo {
  ok: boolean;
  value?: unknown;
  error?: unknown;
}

/** No path parameters and no bindings: `index` takes no arguments (`chirps.rs:5`). */
const NO_PARAMS: Record<string, unknown> = Object.create(null);

/**
 * A `String` clone. `slice()` of a whole string is allowed to return the same
 * string; rebuilding it allocates the copy `located` and `parts.clone` make.
 */
function cloneString(value: string): string {
  return value === "" ? "" : value[0]! + value.slice(1);
}

/**
 * The arguments a handler receives, one extractor per argument Rust declares.
 *
 * `index` declares none. Axum's zero-argument handler (`axum handler/mod.rs:216`)
 * ignores the request. `show` declares `Chirp` (`chirps.rs:16`). That argument is the
 * handler's last, so it is `FromRequest` (`routing/handler.rs:99`), and `Chirp`'s
 * `FromRequestParts` (`model-macros/src/model.rs:994`) is called through the blanket
 * `FromRequest` that drops the body (`axum-core extract/mod.rs:98-104`).
 *
 * The model is then placed on the params object the TypeScript handlers already
 * destructure (`{ chirp }`). Unbound path parameters stay strings, which is the
 * existing handler contract; neither chirper handler declares one.
 */
export async function extractArguments(
  state: RequestState,
  parameterNames: readonly string[],
  bindings: ReadonlyMap<string, Binding>,
): Promise<Record<string, unknown>> {
  if (parameterNames.length === 0 && bindings.size === 0) return NO_PARAMS;

  if (bindings.size === 0) {
    const params: Record<string, unknown> = Object.create(null);
    for (const [name, value] of state.route?.params ?? []) params[name] = value;
    return params;
  }

  // `let (mut parts, _) = req.into_parts()` drops the body unread. A GET body is
  // null, so this frees nothing and starts no read. A present body is cancelled,
  // which is that drop: the model extractor runs as `FromRequest`, so the handler
  // never sees the body.
  const body = state.fetch.body;
  if (body !== null) void body.cancel();

  const params: Record<string, unknown> = Object.create(null);
  for (const [name, value] of state.route?.params ?? []) {
    if (!bindings.has(name)) params[name] = value;
  }
  for (const [name, model] of bindings) {
    params[name] = await extractModel(state, name, model);
  }
  return params;
}

/**
 * `routing/model.rs` `find` (`:132`): `located`, then `find_at`.
 * `find_at` (`:179`) memoizes the lookup with `once_for` and turns `None` into a 404.
 */
async function extractModel(state: RequestState, name: string, model: Binding): Promise<unknown> {
  const located = locate(state, name);
  const found = await onceFor(model, located.param, located.parents, () =>
    model.resolveRouteBinding(located.param.value));
  // `Option::or_abort(404)` (`error.rs:888`). A database error was already stored by
  // `once_for` and rethrown above; a missing row is a 404.
  if (found === null) throw new HttpError(404);
  // `once_for` returns a clone (`context/once.rs:154`). The memo keeps the original,
  // so `show`'s `mut chirp` (`chirp.load`) does not change the memoized row.
  return cloneBound(found);
}

/**
 * `model.rs:141` `located`. Builds the route's parameters, splits out `name`, and
 * drops parents when the binding is not scoped. The default is `ScopedBindings::CustomKeys`
 * (`router.rs:86`): only `{name:field}` is scoped, and these routes have no field, so
 * the parent list is cleared (`model.rs:163`).
 */
function locate(state: RequestState, name: string): { param: Parameter; parents: Parameter[] } {
  const route = state.route;
  if (route === undefined) {
    throw new Error("can't find a model: no route has matched");
  }
  const params: Parameter[] = route.params.map(([paramName, value]) => ({
    name: cloneString(paramName),
    value: cloneString(value),
    field: undefined,
  }));
  const index = params.findIndex((param) => param.name === name);
  if (index === -1) {
    throw new Error(
      `can't find a model: the route has no \`${name}\` parameter; to find it by another parameter, call \`request.model("...")\``,
    );
  }
  const param = params[index]!;
  let parents = params.slice(0, index);
  if (param.field === undefined) parents = [];
  return { param, parents };
}

/**
 * `context/once.rs:108` `once_for`, for one lookup. The key is the model (the closure's
 * `TypeId`) and the parameter plus its parents (what `find_at` hashes). The first call
 * computes and stores the `Result`; a later call in the same request gets the stored
 * value. A thrown error is stored too: the model's `find` returns `Err`, it does not panic.
 *
 * The map is `Context::memos()` (`once.rs:124`, `mod.rs:283`). `expect` is `Context::current()`
 * (`once.rs:119`); outside a context Rust panics, and the router only binds inside a request.
 */
async function onceFor(
  model: Binding,
  param: Parameter,
  parents: readonly Parameter[],
  compute: () => Promise<unknown>,
): Promise<unknown> {
  const memos = Context.expect("laravel::once_for()").memos().values;
  let bucket = memos.get(model);
  if (bucket === undefined) {
    bucket = new Map();
    memos.set(model, bucket);
  }
  const parentKey = parents.map((parent) => `${parent.name}=${parent.value}`).join("&");
  const key = `${param.name}=${param.value}\0${parentKey}`;
  let pending = bucket.get(key) as Promise<Memo> | undefined;
  if (pending === undefined) {
    pending = Promise.resolve().then(compute).then(
      (value) => ({ ok: true, value }),
      (error: unknown) => ({ ok: false, error }),
    );
    bucket.set(key, pending);
  }
  const settled = await pending;
  if (!settled.ok) throw settled.error;
  return settled.value;
}

function cloneBound<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof Model) return cloneModel(value) as T;
  const clone = Object.create(Object.getPrototypeOf(value)) as T;
  Object.assign(clone as object, value as object);
  const connection = (value as { __connection?: string }).__connection;
  if (connection !== undefined) {
    Object.defineProperty(clone, "__connection", { value: connection, enumerable: false });
  }
  return clone;
}

/**
 * `handler.rs:85` and `:101`: `self(...).await.into_response().into_http()`.
 *
 * `Response::into_response` is the identity (`into_response.rs:131`). Axum's handler
 * then maps the body through `Body::new` (`axum handler/mod.rs:217`), which downcasts
 * a body it already owns and copies no bytes. `json()` has already run `to_vec` and
 * the content-type tuple. A `PendingError` from a failed `json()` is left for the boundary.
 */
export function intoHttp(response: Response): Response {
  return response;
}

/**
 * The route's response boundary (`errors/boundary.rs:73`), outside the timeout and
 * around the handler (`routing/table.rs:731-734`). On a response with no `PendingError`
 * it still clones the request parts, checks for a file or storage body, and looks for
 * the pending error. Those checks miss on the chirper 200s. The kernel calls this again
 * around boot and the middleware (`foundation/kernel.rs:41`), so an unmatched path pays
 * for the parts clone too.
 */
export async function responseBoundary(
  state: RequestState,
  api: boolean,
  next: () => Promise<Response>,
): Promise<Response> {
  // `parts.clone()` (`boundary.rs:80`). The snapshot is what error rendering reads.
  // `CurrentRoute`'s params are part of the extensions clone.
  const snapshot = {
    method: state.method,
    url: state.fetch.url,
    headers: new Headers(state.fetch.headers),
    params: state.route?.params.map(([name, value]) => [cloneString(name), cloneString(value)] as const),
  };

  let response: Response;
  try {
    // `panic::catch_unwind` around the inner call (`boundary.rs:83`).
    response = await next();
  } catch (error) {
    response = pendingError(error);
  }

  const replay = new Request(snapshot.url, { method: snapshot.method, headers: snapshot.headers });
  response = await servePendingFile(response, replay);
  const error = PENDING_ERROR in response
    ? (response as Response & { [PENDING_ERROR]: unknown })[PENDING_ERROR]
    : undefined;
  if (error === undefined) return response;

  // `boundary.rs:99` rebuilds the request from the snapshot before rendering.
  void snapshot.params;
  return renderError(error, replay, api, state.debug);
}

/**
 * `boundary.rs:117` `serve_pending_file`. Neither extension is set on a JSON response,
 * so both removals miss. The lookups still run.
 */
async function servePendingFile(response: Response, request: Request): Promise<Response> {
  if (PENDING_FILE in response) return response;
  if (PENDING_STORAGE in response) {
    const pending = (response as Response & { [PENDING_STORAGE]: import("../storage/web.ts").FileResponse })[PENDING_STORAGE];
    const { resolvePendingStorage } = await import("../storage/web.ts");
    const served = await resolvePendingStorage(pending, request.method, request.headers);
    const merged = new Response(served.body, { status: served.status, headers: served.headers });
    for (const [key, value] of response.headers) {
      if (!["content-type", "content-length", "content-range", "content-disposition"].includes(key)) {
        merged.headers.set(key, value);
      }
    }
    return merged;
  }
  return response;
}
