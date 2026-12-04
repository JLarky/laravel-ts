/**
 * Email verification (`laravel-rust-0.1.4/src/auth/verification.rs`).
 *
 * A link is a temporary signed URL that works for 60 minutes, and only while the user still
 * has the address it was sent to. Links are not stored. Mail delivery is the caller's: the
 * Rust type queues a `VerificationEmail`, and this port has no mailer, so {@link sendLink}
 * hands the URL to `deliver`.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import type { RequestState } from "../http/state.ts";
import { systemNow } from "../session/clock.ts";
import { Auth } from "./guard.ts";
import { signingKeys, temporarySignedUrl, verifySignature, InvalidSignature } from "./signed.ts";
import { AuthRegistry } from "./registry.ts";
import { idString, markVerified, type Authenticatable, type MustVerifyEmail, type UserProvider, type UserType } from "./types.ts";
import { UnauthenticatedError } from "./unauthenticated.ts";

const LIFETIME_SECONDS = 60 * 60;

/** A link for another user, or for an address the user no longer has (`InvalidVerificationLink`). */
export class InvalidVerificationLink extends HttpError {
  constructor() {
    super(403, "This verification link is invalid.");
    this.name = "InvalidVerificationLink";
  }
}

export interface VerificationMessage {
  /** The link that verifies the address. */
  readonly url: string;
  readonly subject: string;
  /** How many minutes the link works. The Rust mail view says this. */
  readonly minutes: number;
}

/** SHA-1 of the email address, hex (`verification.rs` `hash`). The signature prevents forgery. */
export function emailHash(email: string): string {
  return createHash("sha1").update(email, "utf8").digest("hex");
}

export class EmailVerification<U extends Authenticatable & MustVerifyEmail> {
  readonly #auth: Auth<U>;
  readonly #provider: UserProvider<U>;
  readonly #request: RequestState;
  readonly #page: string | undefined;

  private constructor(auth: Auth<U>, provider: UserProvider<U>, request: RequestState, page: string | undefined) {
    this.#auth = auth;
    this.#provider = provider;
    this.#request = request;
    this.#page = page;
  }

  static async of<U extends Authenticatable & MustVerifyEmail>(
    type: UserType<U>,
    request?: RequestState,
  ): Promise<EmailVerification<U>> {
    const state = request ?? Context.expect("EmailVerification").httpState();
    if (state === undefined) throw new HttpError(500, "authentication needs the application's services");
    const services = Context.expect("EmailVerification").services();
    const found = services.built(AuthRegistry);
    const slot = found?.slotFor(type);
    if (found === undefined || slot === undefined) {
      throw new HttpError(
        500,
        `no session guard logs in \`${type.name}\`: \`withAuth\` registers the application's one session guard`,
      );
    }
    return new EmailVerification(await Auth.of(type, state), await slot.resolve(), state, found.pages.path("verifyEmail"));
  }

  /**
   * The link that verifies `user`. It opens the `verifyEmail` page and works for 60 minutes.
   * `{id}` and `{hash}` are the user's id and {@link emailHash}.
   */
  url(user: U): string {
    const page = this.#page;
    if (page === undefined) {
      throw new HttpError(
        500,
        "verification links need a page to open: mark the handler that verifies emails `#[laravel::auth::page(verify_email)]`",
      );
    }
    const key = signingKeys(Context.expect("EmailVerification").config())[0];
    if (key === undefined) {
      throw new HttpError(500, "URLs can't be signed without an `APP_KEY`");
    }
    const expiresAt = Math.floor(systemNow() / 1000) + LIFETIME_SECONDS;
    return temporarySignedUrl(Context.expect("EmailVerification").origin(), page, {
      id: idString(user.authId()),
      hash: emailHash(user.emailForVerification()),
    }, expiresAt, key);
  }

  /** Does nothing when the address is already verified. Otherwise calls `deliver` with the link. */
  async sendLink(user: U, deliver: (message: VerificationMessage) => Promise<void>): Promise<void> {
    if (user.hasVerifiedEmail()) return;
    await deliver({
      url: this.url(user),
      subject: "Verify your email address",
      minutes: LIFETIME_SECONDS / 60,
    });
  }

  /**
   * Verifies the logged-in user's email with the link this request opened (`verify`).
   * A guest is sent to log in. A changed, unsigned, or expired link is a 403
   * {@link InvalidSignature}. A link for someone else is {@link InvalidVerificationLink}.
   * Opening a link twice succeeds.
   */
  async verify(): Promise<U> {
    const user = await this.#auth.user();
    if (user === undefined) throw new UnauthenticatedError();
    const config = Context.expect("EmailVerification").config();
    try {
      verifySignature(config, this.#request.origin, this.#request.pathname, this.#request.query, []);
    } catch (error) {
      if (error instanceof InvalidSignature) throw error;
      throw error;
    }
    const id = idString(user.authId());
    const hash = emailHash(user.emailForVerification());
    const givenId = param(this.#request, "id");
    const givenHash = param(this.#request, "hash");
    if (!(same(givenId, id) && same(givenHash, hash))) throw new InvalidVerificationLink();
    if (user.hasVerifiedEmail()) return user;
    await markVerified(this.#provider, user);
    const reloaded = await this.#provider.find(user.authId());
    if (reloaded === undefined) throw new UnauthenticatedError();
    return reloaded;
  }
}

function param(request: RequestState, name: string): string {
  return request.route?.params.find(([key]) => key === name)?.[1] ?? "";
}

function same(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
