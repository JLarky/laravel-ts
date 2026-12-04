/**
 * Laravel's `Encrypter` (`laravel-rust-core-0.1.4/src/crypt/mod.rs`).
 *
 * A payload is base64 JSON `{iv, value, mac, tag}` (`mod.rs:441-463`). CBC ciphers MAC the
 * base64 `iv` and `value` with HMAC-SHA256 (`hmac.rs:8`) and leave `tag` empty. GCM ciphers
 * leave `mac` empty and put the 16-byte tag in `tag`. Decryption tries the current key, then
 * each previous key (`mod.rs:356-417`).
 */

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
  type CipherGCM,
  type DecipherGCM,
} from "node:crypto";

export type CipherName = "aes-128-cbc" | "aes-256-cbc" | "aes-128-gcm" | "aes-256-gcm";

const CIPHERS: readonly CipherName[] = ["aes-128-cbc", "aes-256-cbc", "aes-128-gcm", "aes-256-gcm"];

export function cipherName(value: string | undefined): CipherName {
  const name = (value ?? "aes-256-cbc").toLowerCase();
  if ((CIPHERS as readonly string[]).includes(name)) return name as CipherName;
  return "aes-256-cbc";
}

function keySize(cipher: CipherName): number {
  return cipher.startsWith("aes-128") ? 16 : 32;
}

function ivSize(cipher: CipherName): number {
  return cipher.endsWith("-gcm") ? 12 : 16;
}

function isAead(cipher: CipherName): boolean {
  return cipher.endsWith("-gcm");
}

/** `Cipher::parse_key` (`mod.rs:142-156`): `base64:...` or the raw key bytes, of the cipher's size. */
export function parseKey(key: string | Uint8Array, size: number): Uint8Array {
  const bytes = typeof key === "string"
    ? key.startsWith("base64:") ? Buffer.from(key.slice("base64:".length), "base64") : Buffer.from(key, "utf8")
    : Buffer.from(key);
  if (bytes.length !== size) {
    throw new Error(`the application encryption key is ${bytes.length} bytes, but the cipher needs ${size}`);
  }
  return bytes;
}

/** `Encrypter::generate_key` (`mod.rs:247-253`). */
export function generateKey(cipher: CipherName = "aes-256-cbc"): string {
  return `base64:${randomBytes(keySize(cipher)).toString("base64")}`;
}

function sign(key: Uint8Array, parts: readonly string[]): string {
  const mac = createHmac("sha256", key);
  for (const part of parts) mac.update(part, "utf8");
  return mac.digest("hex");
}

function macMatches(key: Uint8Array, parts: readonly string[], signature: string): boolean {
  const expected = Buffer.from(sign(key, parts), "utf8");
  const actual = Buffer.from(signature, "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

interface Payload {
  iv: string;
  value: string;
  mac: string;
  tag: string;
}

function encodePayload(payload: Payload): string {
  // Field order matches serde_json on the struct (`mod.rs:441-448`).
  const json = JSON.stringify({
    iv: payload.iv,
    value: payload.value,
    mac: payload.mac,
    tag: payload.tag,
  });
  return Buffer.from(json, "utf8").toString("base64");
}

function decodePayload(payload: string): Payload | undefined {
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(payload.trim(), "base64").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof json !== "object" || json === null) return undefined;
  const record = json as Record<string, unknown>;
  if (typeof record.iv !== "string" || typeof record.value !== "string" || typeof record.mac !== "string") {
    return undefined;
  }
  return {
    iv: record.iv,
    value: record.value,
    mac: record.mac,
    tag: typeof record.tag === "string" ? record.tag : "",
  };
}

export class Encrypter {
  readonly cipher: CipherName;
  /** The key material `APP_KEY` and `APP_PREVIOUS_KEYS` were given, current key first. */
  readonly keys: readonly string[];
  readonly #decoded: readonly Uint8Array[];

  constructor(cipher: CipherName, keys: readonly string[], decoded: readonly Uint8Array[]) {
    this.cipher = cipher;
    this.keys = keys;
    this.#decoded = decoded;
  }

  /** `Encrypter::new` (`mod.rs:211`). `key` is raw bytes or a `base64:` string. */
  static fromKey(key: string | Uint8Array, cipher: CipherName = "aes-256-cbc"): Encrypter {
    const material = typeof key === "string" ? key : `base64:${Buffer.from(key).toString("base64")}`;
    return new Encrypter(cipher, [material], [parseKey(key, keySize(cipher))]);
  }

  /** Current key, then previous keys (`mod.rs:262`). */
  decodedKeys(): readonly Uint8Array[] {
    return this.#decoded;
  }

  key(): Uint8Array {
    return this.#decoded[0]!;
  }

  /** `Encrypter::encrypt_string` (`mod.rs:278`). */
  encryptString(value: string): string {
    return this.encryptBytes(Buffer.from(value, "utf8"));
  }

  /** `Encrypter::decrypt_string` (`mod.rs:289`). Throws when the payload is not ours. */
  decryptString(payload: string): string {
    return this.decryptBytes(payload).toString("utf8");
  }

  private encryptBytes(plaintext: Buffer): string {
    const iv = randomBytes(ivSize(this.cipher));
    const key = this.key();
    let ciphertext: Buffer;
    let tag = Buffer.alloc(0);
    if (isAead(this.cipher)) {
      const cipher = createCipheriv(this.cipher, key, iv) as CipherGCM;
      ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      tag = cipher.getAuthTag();
    } else {
      const cipher = createCipheriv(this.cipher, key, iv);
      ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    }
    const ivText = iv.toString("base64");
    const valueText = ciphertext.toString("base64");
    const mac = isAead(this.cipher) ? "" : sign(key, [ivText, valueText]);
    return encodePayload({ iv: ivText, value: valueText, mac, tag: tag.toString("base64") });
  }

  private decryptBytes(payload: string): Buffer {
    const decoded = decodePayload(payload);
    if (decoded === undefined) throw new Error("The payload is invalid.");
    const iv = Buffer.from(decoded.iv, "base64");
    const ciphertext = Buffer.from(decoded.value, "base64");
    const tag = Buffer.from(decoded.tag, "base64");
    if (iv.length !== ivSize(this.cipher)) throw new Error("The payload is invalid.");
    if (isAead(this.cipher)) {
      if (tag.length !== 16) throw new Error("Could not decrypt the data.");
      for (const key of this.#decoded) {
        try {
          const decipher = createDecipheriv(this.cipher, key, iv) as DecipherGCM;
          decipher.setAuthTag(tag);
          return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        } catch {
          // Try the next key (`mod.rs:413-416`).
        }
      }
      throw new Error("Could not decrypt the data.");
    }
    if (tag.length !== 0) throw new Error("Could not decrypt the data.");
    const key = this.#decoded.find((candidate) => macMatches(candidate, [decoded.iv, decoded.value], decoded.mac));
    if (key === undefined) throw new Error("The MAC is invalid.");
    try {
      const decipher = createDecipheriv(this.cipher, key, iv);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error("Could not decrypt the data.");
    }
  }
}

export interface EncrypterConfig {
  readonly key?: string;
  readonly cipher?: string;
  readonly previousKeys?: readonly string[];
}

/**
 * Build the encrypter `App` stores. Returns `undefined` when the key is missing or not the
 * cipher's size, so a request that never encrypts pays nothing and startup still succeeds.
 */
export function tryEncrypter(config: EncrypterConfig): Encrypter | undefined {
  if (config.key === undefined || config.key === "") return undefined;
  const cipher = cipherName(config.cipher);
  try {
    const current = parseKey(config.key, keySize(cipher));
    const previous = (config.previousKeys ?? []).map((key) => parseKey(key, keySize(cipher)));
    const material = [config.key, ...(config.previousKeys ?? [])];
    return new Encrypter(cipher, material, [current, ...previous]);
  } catch {
    return undefined;
  }
}
