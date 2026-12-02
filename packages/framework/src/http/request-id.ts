/**
 * `laravel-rust-http-0.1.4/src/http/request_id.rs::RequestId::of`: the request's
 * ID. A request that arrives with an `X-Request-Id` header keeps it when it's 1
 * to 128 ASCII letters, digits, `-`, `_`, `.`, or `:`; anything else, including
 * a missing header, becomes 32 lowercase hex digits from 16 random bytes. The
 * kernel computes it once, as Rust's kernel does (`kernel.rs:98`), and the
 * request state carries it to the response header.
 */
const REASONABLE = /^[a-zA-Z0-9_.:-]{1,128}$/;

export function requestIdOf(headers: Headers): string {
  const provided = headers.get("x-request-id");
  if (provided !== null && REASONABLE.test(provided)) return provided;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}
