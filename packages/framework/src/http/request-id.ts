/**
 * `laravel-rust-http-0.1.4/src/http/request_id.rs::RequestId::of`: the request's
 * ID. A request that arrives with an `X-Request-Id` header keeps it when it's 1
 * to 128 ASCII letters, digits, `-`, `_`, `.`, or `:`; otherwise the request
 * gets a new ID of 32 hex digits. The kernel computes it once, as Rust's kernel
 * does, and the request-id middleware reuses it for the response header.
 */
export function requestIdOf(headers: Headers): string {
  const provided = headers.get("x-request-id");
  if (provided !== null && /^[a-zA-Z0-9_.:-]{1,128}$/.test(provided)) return provided;
  return crypto.randomUUID().replaceAll("-", "");
}
