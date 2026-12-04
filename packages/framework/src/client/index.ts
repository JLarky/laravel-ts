/**
 * `@laravel-ts/framework/client` — outgoing HTTP requests and test fakes.
 *
 * Port of `laravel-rust-client-0.1.4/src/http/client/*` and integration tests in
 * `laravel-rust-0.1.4/tests/http_client*.rs`.
 */

export {
  Client,
  DEFAULT_USER_AGENT,
  FRAMEWORK_VERSION,
  type AfterResponse,
  type BeforeSending,
  type ConfigureTransport,
} from "./client.ts";
export {
  PendingRequest,
  get,
  head,
  post,
  put,
  patch,
  del as delete,
  request,
  baseUrl,
  type PendingState,
} from "./pending.ts";
export { Response } from "./response.ts";
export { Request, type SentFile } from "./request.ts";
export {
  ClientHttpError,
  ClientHttpError as Error,
  ConnectionError,
  DecodeError,
  InvalidRequest,
  isPermanentStatus,
  redact,
} from "./error.ts";
export { Attachment } from "./attachment.ts";
export { Backoff, retryAfterMs } from "./retry.ts";
export {
  fake,
  response,
  sequence,
  failedConnection,
  HttpFake,
  FakeResponse,
  Sequence,
  FakeHandler,
} from "./fake.ts";
export { StreamedResponse } from "./stream.ts";
export { TransportBuilder } from "./transport.ts";
export { expand as expandUrlTemplate } from "./template.ts";
export { patternMatches } from "./pattern.ts";