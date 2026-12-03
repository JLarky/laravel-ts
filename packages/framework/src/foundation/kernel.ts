// Ports `laravel-rust-0.1.4/src/foundation/kernel.rs`: the kernel work every
// request pays for before the middleware stack runs — proxy headers stripped,
// trailing slashes trimmed, the URL parsed once, the request ID chosen, the
// request's span and context scope entered, and the summary line that is
// written when the response's body ends, with the route and status fields
// recorded on the span. The kernel wraps the whole request — here around the
// middleware stack, there around the router — so everything a request does
// runs inside it.
//
// Skipped, with the reason recorded in `HTTP_PARITY.md`: the health-check and
// reload-stream spans (`Span::none()`), the shutdown cut-off, and `RecordRoot`,
// which only the testing layer and Laravel Cloud use.

import { STATUS_CODES } from "node:http";
import { requestOrigin } from "../http/context.ts";
import { responseBoundary } from "../http/handler.ts";
import { TrustProxies } from "../http/middleware/proxies.ts";
import { requestIdOf } from "../http/request-id.ts";
import { COMPLETE_BODY } from "../http/response.ts";
import { rebuildRequest, NO_INPUT, type RequestState } from "../http/state.ts";
import { Boot } from "./boot.ts";
import { App, Context, ContextRequest, Extensions, type CutOff } from "./context.ts";
import { Services } from "./container.ts";
import {
  createSpan,
  DisplayValue,
  durationMs,
  emitEvent,
  endNow,
  eventEnabled,
  fail,
  httpMethod,
  requestScope,
  type RequestScope,
  Summary,
  type Span,
  REQUEST_TARGET,
} from "./telemetry.ts";

/** `kernel.rs::CLIENT_CLOSED_REQUEST`: `499`, nginx's status for a client that left first. */
const CLIENT_CLOSED_REQUEST = 499;

/** The extension keys the kernel inserts (`kernel.rs:90-99`): `Arc<Config>`, the encrypter, `AuthCache`, `RequestId`. */
const CONFIG = Symbol("Arc<Config>");
const ENCRYPTER = Symbol("Result<Encrypter, KeyError>");
const REQUEST_ID = Symbol("RequestId");

/** `auth/guard.rs::AuthCache` (`guard.rs:126`): the request's cache of resolved guards, empty until an `Auth` fills it. */
class AuthCache {
  readonly values = new Map<unknown, unknown>();
}

export interface KernelOptions {
  /** `config.app.env`: outside local development the request line stays at debug level. */
  env: string;
  debug: boolean;
  /** `APP_URL`, whose host `TrustHosts` trusts outside `local` and `testing`. */
  appUrl: string;
  /** `kernel.rs::Kernel::app`: the application every request's context is made of. */
  app: App;
}

/**
 * The kernel's layer around the stack, as `kernel.rs::wrap`'s `Handle` is the outermost layer.
 * The request's URL is parsed once here, as Rust's request arrives with its `Uri` already
 * parsed, and every part the request needs travels on the state.
 */
export function kernelHandler(
  stack: (state: RequestState) => Promise<Response>,
  { env, debug, appUrl, app }: KernelOptions,
): (request: Request) => Promise<Response> {
  const proxies = new TrustProxies();

  return (incoming) => {
    // The one URL parse of the request (`kernel.rs:96` reads the already-parsed `Uri`).
    const url = new URL(incoming.url);
    let fetch = proxies.apply(incoming, url);

    // `kernel.rs::trim_trailing_slashes`, before the span records the path, without the
    // `public/` directory exception (static file serving is outside the slice).
    const pathname = trimTrailingSlashes(url.pathname);
    if (pathname !== url.pathname) {
      url.pathname = pathname;
      fetch = rebuildRequest(fetch, url, fetch.headers);
    }

    // What the kernel puts on the request before anything else sees it (`kernel.rs:90-92`).
    const extensions = new Extensions();
    extensions.insert(CONFIG, app.config);
    extensions.insert(ENCRYPTER, app.encrypter);
    extensions.insert(AuthCache, new AuthCache());

    const method = fetch.method;
    const id = requestIdOf(fetch.headers);
    extensions.insert(REQUEST_ID, id);
    const origin = requestOrigin(fetch, url);

    const span = requestSpan(id, method, pathname, origin);
    const scope: RequestScope = { span, requestId: id };
    const state: RequestState = {
      fetch,
      method,
      pathname,
      origin,
      query: url.search.slice(1),
      requestId: id,
      input: NO_INPUT,
      env,
      appUrl,
      debug,
    };

    // `kernel.rs:119`: the request's context, around the request's own state.
    const context = Context.create(app, new ContextRequest(fetch.headers, pathname, state.query, origin, extensions));
    // The stack receives `state` as its argument, as the axum request is the service argument.
    // Binding it here lets `currentRequest` and `currentRoute` read it off this context.
    context.setHttpState(state);

    // Outside local development, the platform's access logs already record each request,
    // so the line is written at debug level there (`kernel.rs`, `RequestLine.quiet`).
    const line: RequestLine = {
      context: context.clone(),
      span,
      method,
      path: pathname,
      started: performance.now(),
      quiet: env !== "local",
      status: CLIENT_CLOSED_REQUEST,
    };

    // `kernel.rs:137`: the receiver that says whether the server is cutting requests off.
    const cutOff = context.cuttingOff();

    // The request's span, context, and log line, around everything else. The span is entered
    // outermost and the context inside it, as `kernel.rs:138` instruments the scoped future.
    return requestScope.run(scope, () => context.clone().scope(async () => {
      // `kernel.rs:140-143`: a `biased` select polls the cut-off before the handler.
      let response: Response;
      if (cutOff.poll()) {
        response = new Response("The server stopped before the request finished.", {
          status: 503,
          headers: { connection: "close" },
        });
      } else {
        // `kernel.rs:41`: the kernel's `ResponseBoundary`, outside `WithServices` and the
        // middleware. Its success path clones the request parts on every request, including
        // an unmatched path, before the stack runs. `api` is false: routing has not matched.
        response = await responseBoundary(state, false, async () => {
          // `WithServices` (`kernel.rs:54-67`): the one boot every request awaits, then the
          // request's services. A failed boot is the error's response.
          let booted = true;
          try {
            const booting = app.part(Boot).run();
            if (booting !== undefined) await booting;
            extensions.insert(Services, app.services);
          } catch {
            booted = false;
          }
          return booted
            ? await stack(state)
            : new Response('{"message":"Server Error"}', { status: 500, headers: { "content-type": "application/json" } });
        });
      }

      // `kernel.rs:156`: the response carries the request's ID unless it set its own.
      if (!response.headers.has("x-request-id")) response.headers.set("x-request-id", id);

      const status = response.status;
      span.record("http.response.status_code", status);
      if (status >= 500) {
        // A response that fails the request's span, described by its reason phrase. Rust reads
        // the error the boundary handled, which this port's boundary doesn't expose.
        fail(span, Summary.serverStatus(status, STATUS_CODES[status] ?? "Unknown Status"));
      }
      // The server drops the body of a response that can't have one unread, so the line
      // keeps its status.
      if ((status >= 100 && status < 200) || status === 204 || status === 304) {
        line.status = status;
      }

      // The framing the runtime's transport adds below the kernel: an empty body declares
      // its length, and a `HEAD` response drops the body it would have had.
      if (!response.body && !response.headers.has("content-length") && status !== 204 && status !== 304) {
        response.headers.set("content-length", "0");
      }

      const outgoing = logged(response, line, scope, context, method !== "HEAD");
      if (method === "HEAD") {
        // The transport drops a HEAD response's body below the kernel, as hyper drops it
        // without polling: the line keeps the 499 of a body that was never read, and the
        // response the runtime gets carries no body to send.
        void outgoing.body?.cancel().catch(() => {});
        return new Response(null, {
          status: outgoing.status,
          statusText: outgoing.statusText,
          headers: outgoing.headers,
        });
      }
      return outgoing;
    }));
  };
}

/** `kernel.rs::trim_trailing_slashes`, without the `public/` directory exception. */
function trimTrailingSlashes(pathname: string): string {
  if (pathname.length <= 1 || !pathname.endsWith("/")) return pathname;
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** A request's summary line, written when the request ends (`kernel.rs::RequestLine`). */
interface RequestLine {
  /** `RequestLine::context` (`kernel.rs:123`): the request's context, kept until the line is written. */
  context: Context;
  span: Span;
  method: string;
  path: string;
  started: number;
  quiet: boolean;
  status: number;
}

/**
 * `kernel.rs::request_span`: the request's span, which its handler, its log
 * lines, and its OpenTelemetry trace run in. `route`, `otel.status_code`,
 * `http.route`, and `http.response.status_code` start as `field::Empty` and are
 * recorded after routing and after the response.
 */
function requestSpan(id: string, method: string, path: string, origin: string): Span {
  const otel = httpMethod(method);
  return createSpan("info", REQUEST_TARGET, "request", [
    // `%` records a Display value, formatted bare, as `id=…` rather than `id="…"`.
    ["id", new DisplayValue(id)],
    ["method", new DisplayValue(method)],
    ["path", new DisplayValue(path)],
    ["route", undefined],
    ["otel.name", otel.name],
    ["otel.kind", "server"],
    ["otel.status_code", undefined],
    ["http.request.method", otel.attribute],
    ["http.request.method_original", otel.original ?? undefined],
    ["http.route", undefined],
    ["http.response.status_code", undefined],
    ["url.path", new DisplayValue(path)],
    ["url.scheme", origin.split("://")[0]],
  ]);
}

/** `kernel.rs`'s `RequestLine::drop`: the request's summary line, written once the request ends. */
function dropRequestLine(line: RequestLine): void {
  const elapsed = (performance.now() - line.started) / 1000;
  // `kernel.rs` computes `duration_ms` in `Drop`, outside the macro. The elapsed label and the
  // message are the macro's format arguments: a disabled `tracing::debug!` callsite never
  // builds them, so neither does a filtered-out line.
  const duration = durationMs(elapsed);
  const level = line.quiet ? "debug" : "info";
  if (eventEnabled(level, REQUEST_TARGET)) {
    emitEvent(
      level,
      REQUEST_TARGET,
      [
        ["status", line.status],
        ["duration_ms", duration],
      ],
      `${line.method} ${line.path} ${line.status} ${elapsedLabel(elapsed)}`,
    );
  }
  // End the OpenTelemetry span now, so detached background work doesn't inflate its
  // duration. No-op in the benchmark build, which has no `opentelemetry` feature.
  endNow(line.span);
}

/**
 * `console/theme.rs::elapsed`: how long something took, as `12.3ms` or `1.25s`,
 * and from a minute up as its two largest whole units, as `1m 5s` or `4d 6h`.
 */
function elapsedLabel(seconds: number): string {
  if (seconds < 1) return `${(seconds * 1000).toFixed(1)}ms`;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;

  const total = Math.floor(seconds);
  const units: Array<[number, string]> = [
    [Math.floor(total / 86_400), "d"],
    [Math.floor(total / 3_600) % 24, "h"],
    [Math.floor(total / 60) % 60, "m"],
    [total % 60, "s"],
  ];
  const largest = units.findIndex(([count]) => count > 0);
  const [count, unit] = units[largest]!;
  const [next, nextUnit] = units[largest + 1]!;
  return next === 0 ? `${count}${unit}` : `${count}${unit} ${next}${nextUnit}`;
}

/**
 * `kernel.rs`'s `Logged` over `InContext::wrap`: a response's body that writes
 * the request's line once the body ends (`context/body.rs` re-enters the span
 * and the request's context on every pull). A body that ends or fails records
 * the response's status first; a body the server drops unread keeps the line's
 * status, since the client left first.
 *
 * Every body is wrapped, as `kernel.rs:183` wraps every one. A body the runtime
 * already owns whole — `json()` and the error pages build theirs from one
 * buffer, marked with {@link COMPLETE_BODY} — ends as soon as it is handed
 * over, so its line is recorded on the spot, without a stream adapter; nothing
 * is left to poll or to re-enter the context for, the way polling Rust's
 * `Full` body only ever yields the buffer it already holds. Null bodies do the
 * same, as Rust's empty body is `is_end_stream` the moment it is dropped.
 */
function logged(
  response: Response,
  line: RequestLine,
  scope: RequestScope,
  context: Context,
  eager: boolean,
): Response {
  const status = response.status;
  const body = response.body;
  // `InContext::wrap` (`body.rs:48`, `kernel.rs:147`): every response's body takes a clone of the
  // context and its own receiver for the server's cut-off.
  const inContext: InContext = { context: context.clone(), cutOff: context.cuttingOff() };
  if (body === null) {
    line.status = status;
    dropRequestLine(line);
    return response;
  }
  if (eager && COMPLETE_BODY in response) {
    // The one poll that hands over the buffer (`body.rs:64-87`): the span entered, the context
    // cloned and scoped again, and the cut-off polled before the inner body is.
    entered(inContext, scope, () => {});
    line.status = status;
    dropRequestLine(line);
    return response;
  }

  const reader = body.getReader();
  let dropped = false;
  let cancelled = false;
  const dropOnce = () => {
    if (dropped) return;
    dropped = true;
    dropRequestLine(line);
  };
  let controller: ReadableStreamDefaultController<Uint8Array>;
  // The continuations of the read run in the scopes the pull entered, as
  // `InContext::poll_frame` enters the span and the context before it polls.
  const frame = (read: ReadableStreamReadResult<Uint8Array>): void => {
    if (cancelled) return;
    if (read.done) {
      line.status = status;
      controller.close();
      dropOnce();
      return;
    }
    controller.enqueue(read.value);
  };
  const failed = (error: unknown): void => {
    if (cancelled) return;
    line.status = status;
    dropOnce();
    controller.error(error);
  };

  const stream = new ReadableStream<Uint8Array>({
    start: (given) => {
      controller = given;
    },
    // The read's promise is the pull's, so the stream waits for its frame
    // before it pulls again — the only promise on the path, with no `async`
    // wrapper or extra microtask layer between the pull and the frame.
    pull: () =>
      entered(inContext, scope, (cutOff) => {
        if (cutOff) {
          // `body.rs:72-77`: the server stopped, so the body ends in an error.
          void reader.cancel().catch(() => {});
          return Promise.resolve(failed(new Error("the server stopped before the response was sent")));
        }
        return reader.read().then(frame, failed);
      }),
    cancel: (reason) => {
      cancelled = true;
      entered(inContext, scope, () => {
        dropOnce();
        void reader.cancel(reason).catch(() => {});
      });
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** `body.rs::InContext`: a response's body, with the context it re-enters whenever it is polled. */
interface InContext {
  context: Context;
  cutOff: CutOff;
}

/**
 * `InContext::poll_frame` (`body.rs:64-87`): enter the request's span, then a clone of its context
 * (`sync_scope`: the db defaults, the transaction, the task-local), poll the cut-off, and only then
 * run what the poll does. The request state rides on that context; Rust enters no second task-local.
 */
function entered<T>(wrapped: InContext, scope: RequestScope, poll: (cutOff: boolean) => T): T {
  return requestScope.run(scope, () =>
    wrapped.context.clone().scope(() => poll(wrapped.cutOff.poll())));
}
