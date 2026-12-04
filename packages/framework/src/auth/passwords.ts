/**
 * Password resets (`laravel-rust-0.1.4/src/auth/passwords.rs`).
 *
 * The cache keeps a keyed hash of the token for 60 minutes. A link works once, a new link
 * replaces the old one, and a second request inside 60 seconds sends nothing. The hash is
 * HMAC-SHA256 of `token + "\n" + email` under the cipher key, so rotating `APP_KEY` keeps old
 * links working while the old key is in `APP_PREVIOUS_KEYS`.
 *
 * The Rust `send_reset_link` queues mail. There is no mailer in this port, so
 * {@link sendResetLink} calls `deliver` with the user and the token. The reset page's `{token}`
 * parameter and the `email` query string are what a link contains.
 *
 * The cache store's own clock is `Date.now()`. The resend window and the hour limit are also
 * checked against the session clock (`created`), so a test can `travel` without the cache
 * noticing.
 */

import { randomBytes } from "node:crypto";
import { cacheManager } from "../cache/index.ts";
import type { Repository } from "../cache/repository.ts";
import { requireEncrypter } from "../cookie/encrypt.ts";
import type { Encrypter } from "../crypt/encrypter.ts";
import { hmacSign, hmacVerify } from "../crypt/hmac.ts";
import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import { make, type Password } from "../hash/index.ts";
import { systemNow } from "../session/clock.ts";
import { InvalidInput, InvalidInputError } from "../validation/errors.ts";
import { requestSession } from "./intended.ts";
import { AuthRegistry } from "./registry.ts";
import { idString, type Authenticatable, type UserProvider, type UserType } from "./types.ts";

const LIFETIME_MS = 60 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const INVALID = "This password reset token is invalid.";

interface Entry {
  hash: string;
  created: number;
}

export interface ResetDelivery<U> {
  readonly user: U;
  readonly token: string;
  /** The reset page with `{token}` filled in and `email` in the query string. */
  readonly url: string;
  readonly subject: string;
  readonly minutes: number;
}

export class Passwords<U extends Authenticatable> {
  readonly #provider: UserProvider<U>;
  readonly #cache: Repository;
  readonly #encrypter: Encrypter;
  readonly #page: string | undefined;

  private constructor(provider: UserProvider<U>, cache: Repository, encrypter: Encrypter, page: string | undefined) {
    this.#provider = provider;
    this.#cache = cache;
    this.#encrypter = encrypter;
    this.#page = page;
  }

  static async of<U extends Authenticatable>(type: UserType<U>): Promise<Passwords<U>> {
    const context = Context.expect("Passwords");
    const found = context.services().built(AuthRegistry);
    const slot = found?.slotFor(type);
    if (found === undefined || slot === undefined) {
      throw new HttpError(
        500,
        `no session guard logs in \`${type.name}\`: \`withAuth\` registers the application's one session guard`,
      );
    }
    return new Passwords(await slot.resolve(), cacheManager().defaultStore(), requireEncrypter(), found.pages.path("resetPassword"));
  }

  /**
   * Create a token for `email` and pass it to `deliver`, unless the user is missing or a link
   * was sent in the last 60 seconds. Both of those return without calling `deliver`, so the
   * response does not reveal who has an account. If `deliver` throws, the token is deleted.
   */
  async sendResetLink(email: string, deliver: (message: ResetDelivery<U>) => Promise<void>): Promise<void> {
    const page = this.#page;
    if (page === undefined) {
      throw new HttpError(
        500,
        "reset links need a page to open: mark the reset page's handler `#[laravel::auth::page(reset_password)]`",
      );
    }
    await this.sendResetLinkWith(email, async (user, token) => {
      await deliver({
        user,
        token,
        url: resetUrl(page, token, email),
        subject: "Reset your password",
        minutes: LIFETIME_MS / 60_000,
      });
    });
  }

  /** {@link sendResetLink} without building the URL. `deliver` is not called when nothing is sent. */
  async sendResetLinkWith(email: string, deliver: (user: U, token: string) => Promise<void>): Promise<void> {
    const user = await this.#provider.findForLogin(email);
    if (user === undefined) return;
    const key = this.#key(user);
    const now = systemNow();
    const existing = await this.#cache.get<Entry>(key);
    if (existing !== undefined && now - existing.created < RESEND_MS) return;

    const token = randomBytes(32).toString("base64url");
    const entry: Entry = { hash: hmacSign(this.#encrypter.key(), [signedValue(token, email)]), created: now };
    await this.#cache.put(key, entry, LIFETIME_MS);
    try {
      await deliver(user, token);
    } catch (error) {
      await this.#cache.forget(key);
      throw error;
    }
  }

  /** The user when `token` is their current link for `email`. Does not spend the token. */
  async validate(email: string, token: string): Promise<U | undefined> {
    const user = await this.#provider.findForLogin(email);
    if (user === undefined) return undefined;
    const entry = await this.#cache.get<Entry>(this.#key(user));
    if (entry === undefined) return undefined;
    if (systemNow() - entry.created >= LIFETIME_MS) return undefined;
    const material = signedValue(token, email);
    const matches = this.#encrypter.decodedKeys().some((key) => hmacVerify(key, [material], entry.hash));
    return matches ? user : undefined;
  }

  /**
   * Reset the password when `token` is current. The token is deleted first, so the link works
   * once. A bad token is a 422 on `email` and is not spent (`passwords.rs` `reset`).
   */
  async reset(email: string, token: string, password: string | Password): Promise<U> {
    const user = await this.validate(email, token);
    if (user === undefined) throw invalid();
    const hash = await make(password);
    const forgotten = await this.#cache.forget(this.#key(user));
    if (!forgotten) throw invalid();
    await this.#provider.updatePassword(user, hash);
    const reloaded = await this.#provider.find(user.authId());
    if (reloaded === undefined) throw invalid();
    const state = Context.current()?.httpState();
    const session = state === undefined ? undefined : requestSession(state);
    session?.destroyOtherSessions(reloaded.authId());
    return reloaded;
  }

  #key(user: U): string {
    return `password_reset:web:${idString(user.authId())}`;
  }
}

function signedValue(token: string, email: string): string {
  return `${token}\n${email}`;
}

function invalid(): InvalidInputError {
  return new InvalidInputError(new InvalidInput().with("email", INVALID));
}

function resetUrl(pattern: string, token: string, email: string): string {
  const origin = (Context.current()?.origin() ?? "http://localhost").replace(/\/$/, "");
  const path = pattern.replaceAll("{token}", encodeURIComponent(token));
  const url = new URL(path, `${origin}/`);
  url.searchParams.set("email", email);
  return url.toString();
}
