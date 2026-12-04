/**
 * Time-ordered UUIDs. `JobId` and `BatchId` are `uuid7()` (`job.rs:209`, `batch.rs:36`),
 * displayed hyphenated (`job.rs:218`).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `ParseIdError` (`job.rs:241`): "the ID isn't a UUID". */
export class ParseIdError extends Error {
  constructor() {
    super("the ID isn't a UUID");
    this.name = "ParseIdError";
  }
}

export function uuid7(now = Date.now()): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  const ts = BigInt(Math.max(0, Math.trunc(now)));
  bytes[0] = Number((ts >> 40n) & 0xffn);
  bytes[1] = Number((ts >> 32n) & 0xffn);
  bytes[2] = Number((ts >> 24n) & 0xffn);
  bytes[3] = Number((ts >> 16n) & 0xffn);
  bytes[4] = Number((ts >> 8n) & 0xffn);
  bytes[5] = Number(ts & 0xffn);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function parseUuid(id: string): string {
  if (!UUID.test(id)) throw new ParseIdError();
  return id.toLowerCase();
}
