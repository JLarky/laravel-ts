/**
 * `http/request_id.rs`. A kept id is 1–128 ASCII letters, digits, `-`, `_`, `.`, or `:`.
 * Anything else, including a missing header, becomes 32 lowercase hex digits (16 random bytes).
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
