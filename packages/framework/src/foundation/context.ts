/**
 * Ports `laravel-rust-core-0.1.4/src/context/` (`mod.rs`, `values.rs`, `locals.rs`, `once.rs`'s
 * `Memos`, `body.rs`): the `Context` the kernel creates for every request (`kernel.rs:119`), what
 * it holds, and how work finds it.
 *
 * Per request, Rust builds a `RequestState` from the request's head (`mod.rs:105-128`: the
 * origin, path and query, `Referer`, `X-Socket-ID`, `Cloud-Request-ID`, `X-Inertia`, an input
 * slot, a locals map) and a `Context` around it (`mod.rs:395-412`: one shared `State` with the
 * application, the memo map, the database routing states, the `context::add` values, the context's
 * locals and the request). Clones of a `Context` share that state; a clone is a new handle with its
 * own transaction and database-default captures.
 *
 * Work finds the context of the task it runs in: `Context::current()` (`mod.rs:208-217`) clones the
 * task-local one and re-reads the db layer's two task-locals (`db/scope.ts`) into the clone.
 * `Context::scope` (`mod.rs:254-262`) enters all three. This port's task-local is an
 * `AsyncLocalStorage`.
 *
 * Not ported, because nothing on the request path touches it and no field is observable:
 * `RecordReports`, build scopes of factories that run mid-request, the application's reporter,
 * clock and lottery. The fields exist where Rust allocates them per request. Model binding's
 * `once_for` stores its lookup in `Memos` (`http/handler.ts`). That lookup does not use the
 * `once` attribute's caller-location key, the 128-bit key hash, or the weak shared future.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { States, type RoutingState } from "../db/routing.ts";
import {
  capturedTransaction,
  currentDefaults,
  defaultsScope,
  restoreTransaction,
  type Defaults,
} from "../db/scope.ts";
import type { Executor } from "../db/driver.ts";
import type { RequestState } from "../http/state.ts";
import { tryEncrypter, type Encrypter } from "../crypt/encrypter.ts";
import type { AppConfig } from "./config.ts";
import { Services, type ServiceKey } from "./container.ts";

export type { Encrypter };

/** The extension key of the testing layer's `RecordReports`, which the benchmark never sets. */
export const RECORD_REPORTS = Symbol("RecordReports");

/**
 * The request's extensions (`http::Extensions`): a map of one value per type, which the kernel
 * and its layers fill in as a request passes through them (`kernel.rs:61`, `90-99`).
 */
export class Extensions {
  readonly #values = new Map<unknown, unknown>();

  insert(key: unknown, value: unknown): void {
    this.#values.set(key, value);
  }

  get<T>(key: unknown): T | undefined {
    return this.#values.get(key) as T | undefined;
  }
}

/** `mod.rs::App::parts`'s value type: what the framework builds for the application, one per type. */
type Part = unknown;

/** `crypt::KeyError`: the application's key is missing or invalid. */
export class KeyError extends Error {
  readonly reason: "missing" | "invalid";

  constructor(reason: "missing" | "invalid") {
    super(`the application key is ${reason}`);
    this.reason = reason;
  }
}

/** `foundation/shutdown.rs::Shutdown`: the application's stage, which a cut-off request watches. */
export class Shutdown {
  stage: "running" | "stopping" | "cutOff" = "running";

  /**
   * `Shutdown::cutting_off` (`shutdown.rs:102`): subscribes to the stage and returns a future
   * that resolves at the cut-off. Here, a receiver whose `poll` says whether it has.
   */
  cuttingOff(): CutOff {
    return new CutOff(this);
  }
}

/** The future `cutting_off` returns, polled by `InContext::poll_frame` (`body.rs:72`). */
export class CutOff {
  readonly #shutdown: Shutdown;

  constructor(shutdown: Shutdown) {
    this.#shutdown = shutdown;
  }

  /** `Future::poll(..).is_ready()`. */
  poll(): boolean {
    return this.#shutdown.stage === "cutOff";
  }
}

/** `context/mod.rs::App`: the application-wide half of the context, which every request shares. */
export class App {
  readonly config: AppConfig;
  readonly encrypter: Encrypter | KeyError;
  readonly services: Services;
  readonly shutdown = new Shutdown();
  /** Messages `report` recorded, including a cookie the browser would ignore. */
  readonly reports: string[];
  /** `App::parts`: what the framework builds for the application, one value per type. */
  readonly parts = new Map<ServiceKey<Part>, Part>();

  constructor(config: AppConfig, reports: string[] = []) {
    this.config = config;
    this.reports = reports;
    const parsed = config.key === undefined || config.key === ""
      ? undefined
      : tryEncrypter({ key: config.key, cipher: config.cipher, previousKeys: config.previousKeys });
    this.encrypter = parsed ?? new KeyError(config.key === undefined || config.key === "" ? "missing" : "invalid");
    this.services = new Services();
  }

  /** Record an error the request still finishes after, such as an oversized session cookie. */
  report(error: unknown): void {
    this.reports.push(error instanceof Error ? error.message : String(error));
  }

  /** `App::part` (`mod.rs:540`): the framework's value of type `T`, which must have been built. */
  part<T>(key: ServiceKey<T>): T {
    const found = this.parts.get(key);
    if (found === undefined) {
      throw new Error(`the application was built without its \`${key.name}\`, which is a bug in Laravel`);
    }
    return found as T;
  }
}

/** `values.rs::Values`: what `context::add` and `add_hidden` set. */
export class Values {
  readonly logged = new Map<string, unknown>();
  readonly hidden = new Map<string, unknown>();
}

/** `locals.rs::Locals`: a value per type, created the first time it's asked for. */
export class Locals {
  readonly #values = new Map<unknown, unknown>();

  get<T>(key: new () => T): T {
    let value = this.#values.get(key);
    if (value === undefined) {
      value = new key();
      this.#values.set(key, value);
    }
    return value as T;
  }
}

/**
 * `once.rs::Memos`: the values `once_for` computed in this context (`mod.rs:283` `memos()`).
 * One bucket per closure type — model binding uses the model — then the parameter key.
 * Clones of a context share the map, and a different request has a different one.
 */
export class Memos {
  readonly values = new Map<object, Map<string, Promise<unknown>>>();
}

/**
 * `mod.rs::RequestState` (`mod.rs:81-178`): what the context knows of its request, read from the
 * request's head once, as `RequestState::new` does.
 */
export class ContextRequest {
  /** `scheme://host[:port]`, from `request.rs::origin`. */
  readonly origin: string;
  /** The request's path, without its query or a trailing slash. */
  readonly path: string;
  /** The request's query, still percent-encoded and without its `?`. */
  readonly query: string;
  readonly referer: string | undefined;
  /** The `X-Socket-ID` header, which names the browser's broadcast connection. */
  readonly broadcastSocket: string | undefined;
  /** The `Cloud-Request-ID` header, which Laravel Cloud's load balancer sets on each request. */
  readonly cloudRequestId: string | undefined;
  /** Whether the request has the `X-Inertia` header. */
  readonly inertiaVisit: boolean;
  /** The input the request's form was validated from, which a failed validation flashes. */
  input: Record<string, unknown> | undefined;
  readonly locals = new Locals();
  /** `RequestState::reports` (`mod.rs:93`): the testing layer's `RecordReports` extension, if any. */
  readonly reports: unknown;

  constructor(headers: Headers, path: string, query: string, origin: string, extensions: Extensions) {
    this.origin = origin;
    this.path = path;
    this.query = query;
    this.referer = headers.get("referer") ?? undefined;
    this.broadcastSocket = headers.get("x-socket-id") ?? undefined;
    this.cloudRequestId = headers.get("cloud-request-id") ?? undefined;
    this.inertiaVisit = headers.has("x-inertia");
    this.reports = extensions.get(RECORD_REPORTS);
  }

  /** `RequestState::local`: the request's own `T`, created the first time it's asked for. */
  local<T>(key: new () => T): T {
    return this.locals.get(key);
  }
}

/** What clones of one context share (`mod.rs::State`). */
interface State {
  readonly app: App;
  readonly memos: Memos;
  readonly databaseRouting: States;
  readonly values: Values;
  readonly locals: Locals;
  readonly request: ContextRequest | undefined;
  /**
   * The request state the middleware stack passes by argument. Rust moves the axum request
   * through the service, so this is not a second task-local: `currentRequest` and `currentRoute`
   * read it off the context the kernel already entered.
   */
  readonly http: { current: RequestState | undefined };
}

const CURRENT = new AsyncLocalStorage<Context>();

/**
 * The context of one unit of work (`mod.rs::Context`). Clones share one context, including its
 * memoized values and the values added with `context::add`.
 */
export class Context {
  readonly #state: State;
  /** `Context::transaction`: the db transaction this handle restores. */
  transaction: Executor | undefined;
  /** `Context::database_defaults`: the default connections this handle restores. */
  databaseDefaults: Defaults;

  private constructor(state: State, transaction: Executor | undefined, databaseDefaults: Defaults) {
    this.#state = state;
    this.transaction = transaction;
    this.databaseDefaults = databaseDefaults;
  }

  /** `Internals::new` (`mod.rs:395`): a context of `app`, for a request or outside any. */
  static create(app: App, request: ContextRequest | undefined): Context {
    return new Context(
      {
        app,
        memos: new Memos(),
        databaseRouting: new States(),
        values: new Values(),
        locals: new Locals(),
        request,
        http: { current: undefined },
      },
      undefined,
      currentDefaults(),
    );
  }

  /** `#[derive(Clone)]`: a new handle on the same shared state. */
  clone(): Context {
    return new Context(this.#state, this.transaction, this.databaseDefaults);
  }

  /**
   * `Context::current` (`mod.rs:208`): the context of the current task, or `undefined` outside the
   * application. The clone carries the transaction and database defaults in scope now.
   */
  static current(): Context | undefined {
    const context = CURRENT.getStore();
    if (context === undefined) return undefined;
    const handle = context.clone();
    handle.transaction = capturedTransaction();
    handle.databaseDefaults = currentDefaults();
    return handle;
  }

  /** Run application startup work without inheriting the first request's task-local context. */
  static outside<T>(fn: () => T): T {
    return CURRENT.exit(fn);
  }

  /** `Internals::expect` (`mod.rs:427`): the context of the current task, which must exist. */
  static expect(helper: string): Context {
    const context = Context.current();
    if (context === undefined) {
      throw new Error(
        `\`${helper}\` can only be used inside the application: while it handles a request or runs a command`,
      );
    }
    return context;
  }

  /**
   * `Context::scope` / `Internals::sync_scope` (`mod.rs:254`, `440`): run `fn` in this context, so
   * helpers work inside it — the db defaults, the restored transaction, then the task-local itself.
   */
  scope<T>(fn: () => T): T {
    return defaultsScope(this.databaseDefaults, () =>
      restoreTransaction(this.transaction, () => CURRENT.run(this, fn)));
  }

  /** `Context::is_request` (`mod.rs:267`). */
  isRequest(): boolean {
    return this.#state.request !== undefined;
  }

  app(): App {
    return this.#state.app;
  }

  /** `Internals::config` (`mod.rs:455`). */
  config(): AppConfig {
    return this.#state.app.config;
  }

  /** `Internals::services` (`mod.rs:463`). */
  services(): Services {
    return this.#state.app.services;
  }

  /** `Internals::part` (`mod.rs:467`). */
  part<T>(key: ServiceKey<T>): T {
    return this.#state.app.part(key);
  }

  /** `Internals::cutting_off` (`mod.rs:506`). */
  cuttingOff(): CutOff {
    return this.#state.app.shutdown.cuttingOff();
  }

  /** `Internals::request` (`mod.rs:510`): the request this context belongs to, or `undefined`. */
  request(): ContextRequest | undefined {
    return this.#state.request;
  }

  /** `Internals::origin` (`mod.rs:514`): the request's origin, or the configured `app.url` outside one. */
  origin(): string {
    return this.#state.request?.origin ?? this.#state.app.config.url;
  }

  /** `Internals::local` (`mod.rs:521`). */
  local<T>(key: new () => T): T {
    return this.#state.locals.get(key);
  }

  /** `Internals::values` (`mod.rs:525`). */
  values(): Values {
    return this.#state.values;
  }

  /**
   * `Context::fresh`: a new context of the same application, with its own values. A queued job
   * runs here (`queue/payload.rs:334`).
   */
  fresh(): Context {
    return Context.create(this.#state.app, this.#state.request);
  }

  /** `Context::restore_values` (`payload.rs:336`): replace this context's logged and hidden values. */
  restoreValues(logged: Record<string, unknown>, hidden: Record<string, unknown>): void {
    const values = this.#state.values;
    values.logged.clear();
    values.hidden.clear();
    for (const [key, value] of Object.entries(logged)) values.logged.set(key, value);
    for (const [key, value] of Object.entries(hidden)) values.hidden.set(key, value);
  }

  /** `Internals::database_routing` (`mod.rs:534`): the context's read/write routing for connection `id`. */
  databaseRouting(id: number): RoutingState {
    return this.#state.databaseRouting.get(id);
  }

  /** `Internals::memos` (`mod.rs:283`): the map `once_for` stores a lookup in. */
  memos(): Memos {
    return this.#state.memos;
  }

  /**
   * The request state for this context. The kernel sets it once, before `scope`; clones share it.
   * Rust does not have this field — the axum request is the service argument — and the router
   * receives that argument directly. The field exists so `currentRequest` and `currentRoute` can
   * see it without a task-local Rust does not enter.
   */
  setHttpState(state: RequestState): void {
    this.#state.http.current = state;
  }

  httpState(): RequestState | undefined {
    return this.#state.http.current;
  }
}

/** `context::add` (`values.rs:42`): record a value that every log line of the current context carries. */
export function addContextValue(key: string, value: unknown): void {
  Context.expect("laravel::context::add()").values().logged.set(key, value);
}

/** `context::add_hidden` (`values.rs`): a value that is stored on a job but not written to logs. */
export function addHiddenContextValue(key: string, value: unknown): void {
  Context.expect("laravel::context::add_hidden()").values().hidden.set(key, value);
}

/** `context::get` (`values.rs`): a value `add` stored on this context. */
export function getContextValue<T>(key: string): T | undefined {
  return Context.current()?.values().logged.get(key) as T | undefined;
}
