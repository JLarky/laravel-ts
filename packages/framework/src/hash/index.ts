/**
 * Password hashing with bcrypt (`laravel-rust-core-0.1.4/src/hash/mod.rs`).
 *
 * Rust uses the `bcrypt` crate and stores `$2y$` hashes. WebCrypto and workerd's `node:crypto`
 * have no bcrypt, and a native addon would not load in the Worker. This port uses `bcryptjs`,
 * which is pure JavaScript (Blowfish, no `eval`) and runs on Node, Bun, Deno, and workerd.
 * `make` rewrites bcryptjs's `$2a$` prefix to `$2y$`. `check` accepts `$2a$`, `$2b$`, and `$2y$`,
 * including the PHP hashes pinned in `laravel-rust-core`'s `hash/tests.rs`.
 */

import bcrypt from "bcryptjs";
import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";

/** The most bytes of a password bcrypt uses (`hash/mod.rs` `MAX_PASSWORD_BYTES`). */
export const MAX_PASSWORD_BYTES = 72;

const ROUNDS_MIN = 4;
const ROUNDS_MAX = 31;

/** Why `rounds` is not a bcrypt cost, or `undefined` when it is (`hash/mod.rs` `valid_rounds`). */
export function invalidRounds(rounds: number): string | undefined {
  if (Number.isInteger(rounds) && rounds >= ROUNDS_MIN && rounds <= ROUNDS_MAX) return undefined;
  return `bcrypt's rounds must be between ${ROUNDS_MIN} and ${ROUNDS_MAX}, not ${rounds}`;
}

/**
 * `Hashing::from_env` (`config/hashing.rs`). A missing value is 12. A value bcrypt rejects is
 * also 12, and `envError` is set so the application refuses to start. The parsed `rounds` stay
 * 12, which is what `from_env` returns before `Env::validate` fails.
 */
export function hashingFromEnv(value: string | undefined): { rounds: number; envError?: string } {
  if (value === undefined || value === "") return { rounds: 12 };
  if (!/^\d+$/.test(value)) {
    return { rounds: 12, envError: `BCRYPT_ROUNDS is not an integer bcrypt accepts: ${value}` };
  }
  const rounds = Number(value);
  const message = invalidRounds(rounds);
  if (message !== undefined) return { rounds: 12, envError: `BCRYPT_ROUNDS ${message}` };
  return { rounds };
}

/** Throws the startup error Rust's `StartupError::Hashing` uses, when the configured cost is illegal. */
export function assertHashing(rounds: number, envError?: string): void {
  const message = invalidRounds(rounds);
  if (message !== undefined) {
    throw new Error(`the application's password hashing is invalid: ${message}`);
  }
  if (envError !== undefined) throw new Error(envError);
}

/**
 * A stored password hash. Inspection is `PasswordHash([redacted])` (`hash/mod.rs` `Debug`).
 * The hash itself is available through {@link asString}, which is what a column stores.
 */
export class PasswordHash {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  static from(value: string): PasswordHash {
    return new PasswordHash(value);
  }

  asString(): string {
    return this.#value;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "PasswordHash([redacted])";
  }
}

/** A plain-text password. Inspection is `Password([redacted])`. */
export class Password {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  static from(value: string): Password {
    return new Password(value);
  }

  asString(): string {
    return this.#value;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "Password([redacted])";
  }
}

/** `make` refuses a password bcrypt would otherwise cut short (`hash/mod.rs` `PasswordTooLong`). */
export class PasswordTooLong extends HttpError {
  constructor() {
    super(422, "The password may not be longer than 72 bytes.");
    this.name = "PasswordTooLong";
  }
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function textOf(password: string | Password): string {
  return password instanceof Password ? password.asString() : password;
}

function hashOf(hash: string | PasswordHash): string {
  return hash instanceof PasswordHash ? hash.asString() : hash;
}

function configuredRounds(helper: string): number {
  return Context.expect(helper).config().hashing?.rounds ?? 12;
}

// bcryptjs keeps its async Blowfish schedule on the event loop. Overlapping `hash` and `compare`
// calls share that schedule, so a login's check can observe another hash. One runs at a time.
let bcryptQueue: Promise<unknown> = Promise.resolve();

function bcryptExclusive<T>(run: () => Promise<T>): Promise<T> {
  const next = bcryptQueue.then(run, run);
  bcryptQueue = next.then(() => undefined, () => undefined);
  return next;
}

function hashPassword(password: string, rounds: number): Promise<string> {
  return bcryptExclusive(() => new Promise((resolve, reject) => {
    bcrypt.hash(password, rounds, (error, hashed) => {
      if (error !== undefined && error !== null) reject(error);
      else resolve(hashed);
    });
  }));
}

function comparePassword(password: string, hash: string): Promise<boolean> {
  return bcryptExclusive(() => new Promise((resolve, reject) => {
    bcrypt.compare(password, hash, (error, matches) => {
      if (error !== undefined && error !== null) reject(error);
      else resolve(matches);
    });
  }));
}

/** bcryptjs emits `$2a$`. Rust stores `$2y$` (`hash/mod.rs` `format_for_version(TwoY)`). */
function as2y(hash: string): string {
  return hash.startsWith("$2a$") ? `$2y$${hash.slice(4)}` : hash;
}

function isBcrypt(hash: string): boolean {
  return hash.startsWith("$2y$") || hash.startsWith("$2b$") || hash.startsWith("$2a$");
}

/** The cost of a `$2y$` hash, or `undefined` for anything else (`hash/mod.rs` `cost`). */
function costOf(hash: string): number | undefined {
  if (!hash.startsWith("$2y$") || hash.length < 7) return undefined;
  const cost = Number(hash.slice(4, 6));
  return Number.isInteger(cost) ? cost : undefined;
}

/**
 * Hash `password` with the configured rounds and return the `$2y$` hash to store.
 * A password over {@link MAX_PASSWORD_BYTES} is a 422 {@link PasswordTooLong}.
 */
export async function make(password: string | Password): Promise<PasswordHash> {
  const text = textOf(password);
  const rounds = configuredRounds("laravel::hash::make()");
  if (byteLength(text) > MAX_PASSWORD_BYTES) throw new PasswordTooLong();
  return new PasswordHash(as2y(await hashPassword(text, rounds)));
}

/**
 * Whether `password` matches a stored hash. An empty, malformed, or non-bcrypt hash never
 * matches. A longer password is compared by its first 72 bytes, which is bcrypt itself.
 */
export async function check(password: string | Password, hash: string | PasswordHash): Promise<boolean> {
  const stored = hashOf(hash);
  if (!isBcrypt(stored)) return false;
  try {
    return await comparePassword(textOf(password), stored);
  } catch {
    return false;
  }
}

/** `true` unless the hash is `$2y$` with the configured rounds (`hash/mod.rs` `needs_rehash`). */
export function needsRehash(hash: string | PasswordHash): boolean {
  return costOf(hashOf(hash)) !== configuredRounds("laravel::hash::needs_rehash()");
}

/**
 * Whether a login password matches, taking at least as long as a hash with the configured
 * rounds when the account is missing, has no bcrypt hash, or the hash uses other rounds
 * (`hash/mod.rs` `check_login`).
 */
export async function checkLogin(password: string, hash: PasswordHash | undefined): Promise<boolean> {
  const rounds = configuredRounds("laravel::auth");
  if (hash === undefined || !isBcrypt(hash.asString())) {
    await wasteTime(password, rounds);
    return false;
  }
  if (!needsRehash(hash)) return check(password, hash);
  const [matches] = await Promise.all([check(password, hash), wasteTime(password, rounds)]);
  return matches;
}

async function wasteTime(password: string, rounds: number): Promise<void> {
  const bytes = new TextEncoder().encode(password).subarray(0, MAX_PASSWORD_BYTES);
  await hashPassword(new TextDecoder().decode(bytes), rounds);
}
