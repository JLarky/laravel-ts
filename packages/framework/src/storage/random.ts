/** `str/random.rs` `random` — letters and digits, rejection sampling. */

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const LIMIT = 248;

export function randomString(length: number): string {
  let out = "";
  const bytes = new Uint8Array(64);
  while (out.length < length) {
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= LIMIT) continue;
      out += ALPHABET[byte % ALPHABET.length]!;
      if (out.length >= length) break;
    }
  }
  return out;
}