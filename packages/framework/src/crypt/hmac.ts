/**
 * HMAC-SHA256 signatures as lowercase hex (`laravel-rust-core-0.1.4/src/crypt/hmac.rs`).
 * The parts are signed as one message, in order.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

type Part = Uint8Array | string;

export function hmacSign(key: Uint8Array | string, parts: readonly Part[]): string {
  const mac = createHmac("sha256", key);
  for (const part of parts) mac.update(part);
  return mac.digest("hex");
}

/** Constant-time check of a hex signature. A signature that is not hex does not match. */
export function hmacVerify(key: Uint8Array | string, parts: readonly Part[], signature: string): boolean {
  if (signature.length === 0 || signature.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(signature)) return false;
  const expected = Buffer.from(hmacSign(key, parts), "hex");
  const actual = Buffer.from(signature, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
