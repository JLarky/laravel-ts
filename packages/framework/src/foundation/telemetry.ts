// Ports the tracing surface of Laravel Rust that the request kernel uses:
// `laravel-rust-core-0.1.4/src/foundation/telemetry.rs` (the targets, `http_method`,
// `duration_ms`, `Summary`, `fail`, `end_now`) plus the minimal span, event, and
// per-request scope model that `tracing`'s dispatcher and the request `Context`
// provide. OpenTelemetry export, Sentry, and trace propagation are skipped: the
// benchmark build enables only the `database-mysql` feature of `laravel-rust`
// (see `laravel-rust/Cargo.toml`), so `telemetry.rs`'s `propagation` module and
// every `#[cfg(feature = "opentelemetry")]` path are compiled out there.

import { AsyncLocalStorage } from "node:async_hooks";

/** `telemetry.rs`'s targets for the framework's own spans. */
export const REQUEST_TARGET = "laravel::request";
export const TICK_TARGET = "laravel::tick";
export const COMMAND_TARGET = "laravel::console";
export const SCHEDULE_TARGET = "laravel::schedule";
export const QUEUE_TARGET = "laravel::queue";
export const WORKFLOW_TARGET = "laravel::workflow";
export const DB_TARGET = "laravel::db";
export const CACHE_TARGET = "laravel::cache";
export const REDIS_TARGET = "laravel::redis";
export const MAIL_TARGET = "laravel::mail";
export const SMS_TARGET = "laravel::sms";
export const UNTRACED_TARGET = "laravel::untraced";

/** A `tracing` level, ordered as `tracing::Level` orders them. */
export type Level = "trace" | "debug" | "info" | "warn" | "error";

const LEVEL_NUMBERS: Record<Level, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4 };

/**
 * A span or event field. `undefined` is `tracing::field::Empty`: the field exists,
 * is recorded later with `record`, and records nothing while it stays empty.
 * A `DisplayValue` is a value recorded with `%`, which formats bare.
 */
export type FieldValue = string | number | boolean | undefined | DisplayValue;

/** A value recorded with `%`, `tracing::field::display`: formatted bare, not quoted. */
export class DisplayValue {
  readonly text: string;

  constructor(text: string) {
    this.text = text;
  }
}

/** One `tracing` event: its fields in declaration order, then its message. */
export interface LogEvent {
  level: Level;
  target: string;
  fields: Array<[string, FieldValue]>;
  message: string;
}

/** What `init_logging` installs: the channels that format spans and events. */
export interface Subscriber {
  onSpanCreated(span: Span): void;
  onSpanRecord(span: Span, name: string, value: FieldValue): void;
  onEvent(event: LogEvent): void;
  /**
   * Would any channel take an event at this level and target? This is `tracing`'s callsite
   * interest, which a disabled `tracing::debug!` checks before it builds its fields and message.
   */
  eventEnabled(level: Level, target: string): boolean;
  /**
   * Would any channel record a span at this level and target? The answer becomes the span
   * callsite's interest, which `tracing` caches per callsite and checks before it builds the
   * span's fields — a never-interested callsite builds a span with no inner id, whose `record`
   * does nothing (`tracing`'s `__disabled_span`).
   */
  spanEnabled(level: Level, target: string, name: string): boolean;
}

let subscriber: Subscriber | undefined;

/** Each span callsite's cached interest (`tracing_core::callsite`'s `Interest`), per (level, target, name). */
const spanInterest = new Map<string, boolean>();

/** Installs (or removes) the process's subscriber, as `tracing::subscriber::set_global_default` does. */
export function setSubscriber(next?: Subscriber): void {
  subscriber = next;
  spanInterest.clear();
}

/** A span: a target, a name, a level, and fields that `record` can fill later. */
export class Span {
  readonly target: string;
  readonly name: string;
  readonly level: Level;
  /** Every field in declaration order; `undefined` marks `tracing::field::Empty`. */
  readonly fields = new Map<string, FieldValue>();
  /** Each channel's formatted fields, as `FormattedFields` in the span's extensions. */
  readonly formatted = new Map<unknown, { text?: string; json?: Record<string, unknown> }>();

  constructor(level: Level, target: string, name: string, fields: Array<[string, FieldValue]>) {
    this.level = level;
    this.target = target;
    this.name = name;
    for (const [fieldName, value] of fields) this.fields.set(fieldName, value);
  }

  /** Whether the callsite's interest was never: a disabled span records nothing. */
  disabled = false;

  /** `Span::record`: set a field, then tell the subscriber so it appends to its formatted fields. */
  record(name: string, value: FieldValue): void {
    if (this.disabled) return;
    this.fields.set(name, value);
    subscriber?.onSpanRecord(this, name, value);
  }
}

/** `info_span!` and friends: make a span, then tell the subscriber, as `tracing` dispatches its creation. */
export function createSpan(level: Level, target: string, name: string, fields: Array<[string, FieldValue]>): Span {
  const span = new Span(level, target, name, fields);
  subscriber?.onSpanCreated(span);
  return span;
}

/**
 * `tracing`'s disabled span: the callsite's cached interest is never, so the macro builds the
 * span without its field values and without an id, and `record` does nothing
 * (`tracing-0.1.44`'s `span!`, the `__disabled_span` branch).
 */
export function disabledSpan(level: Level, target: string, name: string): Span {
  const span = new Span(level, target, name, []);
  span.disabled = true;
  return span;
}

/**
 * `tracing`'s span callsite interest, cached until the subscriber changes: would any channel
 * record a span of this level, target, and name?
 */
export function spanEnabled(level: Level, target: string, name: string): boolean {
  const key = `${level}\0${target}\0${name}`;
  const cached = spanInterest.get(key);
  if (cached !== undefined) return cached;
  const enabled = subscriber?.spanEnabled(level, target, name) ?? false;
  spanInterest.set(key, enabled);
  return enabled;
}

/** The per-request scope: the request's span and its context values, kept in `AsyncLocalStorage`. */
export interface RequestScope {
  span: Span;
  /** `RequestId::of`, computed once by the kernel and reused by the request-id middleware. */
  requestId: string;
  /** The `Cloud-Request-ID` header, which a JSON line carries as `cloud_request_id`. */
  cloudRequestId: string | undefined;
  /** `context::add` values, which text lines append and JSON lines carry as `context`. */
  logged: Map<string, unknown>;
}

export const requestScope = new AsyncLocalStorage<RequestScope>();

/** The active request's span, as `Span::current` reads it. */
export function currentRequestSpan(): Span | undefined {
  return requestScope.getStore()?.span;
}

/** The kernel's request ID, as the request-id middleware reads `RequestId` from the request's extensions. */
export function currentRequestId(): string | undefined {
  return requestScope.getStore()?.requestId;
}

/** `context::add`: record a value that every log line of the current request carries. */
export function addContextValue(key: string, value: unknown): void {
  const scope = requestScope.getStore();
  if (!scope) throw new Error("laravel::context::add() needs a request scope");
  scope.logged.set(key, value);
}

/** Emit an event to the installed subscriber, as `tracing`'s macros do. */
export function emitEvent(level: Level, target: string, fields: Array<[string, FieldValue]>, message: string): void {
  subscriber?.onEvent({ level, target, fields, message });
}

/**
 * Whether a channel would take an event at this level and target — `tracing`'s callsite
 * check, which a disabled macro uses to skip building its fields and message. With no
 * subscriber installed, nothing is taken.
 */
export function eventEnabled(level: Level, target: string): boolean {
  return subscriber?.eventEnabled(level, target) ?? false;
}

/** An HTTP method as OpenTelemetry's semantic conventions record it (`telemetry.rs::http_method`). */
export interface HttpMethod {
  /** `http.request.method`: the method, or `_OTHER` for a non-standard one. */
  attribute: string;
  /** `http.request.method_original`: a non-standard method as the request sent it. */
  original: string | null;
  /** The method in the span's name: the method, or `HTTP` for a non-standard one. */
  name: string;
}

const STANDARD_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"]);

export function httpMethod(raw: string): HttpMethod {
  if (STANDARD_METHODS.has(raw)) return { attribute: raw, original: null, name: raw };
  return { attribute: "_OTHER", original: raw, name: "HTTP" };
}

/** `telemetry.rs::duration_ms`: the elapsed time in milliseconds, to microsecond precision. */
export function durationMs(elapsedSeconds: number): number {
  return Math.round(elapsedSeconds * 1_000_000) / 1000;
}

/** What a failed span exports about its failure (`telemetry.rs::Summary`). */
export class Summary {
  readonly errorType: string;
  readonly description: string;
  /** `db.response.status_code`: the database's or Redis's own code for the error. */
  readonly responseStatusCode: string | undefined;

  constructor(errorType: string, description: string, responseStatusCode?: string) {
    this.errorType = errorType;
    this.description = description;
    this.responseStatusCode = responseStatusCode;
  }

  /** An outgoing request's response that fails its span, such as `HTTP 404`. */
  static status(status: number): Summary {
    return new Summary(String(status), `HTTP ${status}`);
  }

  /**
   * A response that fails a request's span without an error, described by the status's
   * reason phrase, such as `Bad Gateway` (`telemetry.rs::Summary::server_status`).
   */
  static serverStatus(status: number, reason: string): Summary {
    return new Summary(String(status), reason);
  }
}

/**
 * `telemetry.rs::fail`: the only code that fails a span, recording its status. The
 * benchmark build has no `opentelemetry` feature, so this records `otel.status_code`
 * and nothing else — the summary's `error.type` and description reach an exporter
 * only with the feature, and a disabled span records nothing at all.
 */
export function fail(span: Span, summary?: Summary): void {
  void summary;
  span.record("otel.status_code", "error");
}

/**
 * `telemetry.rs::end_now`: ends the OpenTelemetry span now, so detached background
 * work doesn't inflate its duration. No-op without the `opentelemetry` feature.
 */
export function endNow(span: Span): void {
  void span;
}
