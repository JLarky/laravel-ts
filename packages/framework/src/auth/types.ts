/**
 * The session guard's user and the provider that finds one
 * (`laravel-rust-http-0.1.4/src/auth/mod.rs` `Authenticatable`, `UserProvider`).
 *
 * Rust derives the trait from fields. Here a user object implements {@link Authenticatable}
 * and a {@link UserType} names it. One object identity is one user type, the way `TypeId` is.
 */

import type { Json } from "../session/attributes.ts";
import type { PasswordHash } from "../hash/index.ts";
import type { RequestState } from "../http/state.ts";

export interface Authenticatable {
  authId(): Json;
  /** `None` for a user who cannot log in with a password. */
  authPassword(): PasswordHash | undefined;
  rememberToken(): string | undefined;
}

/**
 * What `#[derive(MustVerifyEmail)]` reads (`auth/verification.rs`).
 * Set {@link UserType.hasVerifiedEmail} as well, so the session guard knows the type verifies.
 */
export interface MustVerifyEmail {
  emailForVerification(): string;
  hasVerifiedEmail(): boolean;
}

/**
 * The user type a guard logs in. `hasVerifiedEmail` is the derive: when it is set, verification
 * links need a `verifyEmail` page (`pages.rs` `check_verification`).
 */
export interface UserType<U extends Authenticatable = Authenticatable> {
  /** Shown in errors. Rust uses `std::any::type_name`. */
  readonly name: string;
  /** `Authenticatable::LOGIN_FIELD`. Defaults to `email`. */
  readonly loginField?: string;
  hasVerifiedEmail?(user: U): boolean;
}

export function loginField<U extends Authenticatable>(type: UserType<U>): string {
  return type.loginField ?? "email";
}

export interface UserProvider<U extends Authenticatable> {
  find(id: Json): Promise<U | undefined>;
  findForLogin(login: string): Promise<U | undefined>;
  updatePassword(user: U, password: PasswordHash): Promise<void>;
  updateRememberToken(user: U, token: string): Promise<void>;
  /**
   * Records that the user verified their email. The default Rust method fails with a 500 that
   * names the provider; {@link markVerified} does that when this is missing.
   */
  markEmailAsVerified?(user: U): Promise<void>;
  /** The column that holds the users' ids. Defaults to `id`. */
  readonly idColumn?: string;
}

/** Authenticates a request without a session (`auth/mod.rs` `RequestGuard`). */
export interface RequestGuard<U extends Authenticatable> {
  user(request: RequestState): Promise<U | undefined>;
}

/** A user's id as a link or a cache key stores it (`auth/mod.rs` `id_string`). */
export function idString(id: Json): string {
  if (typeof id === "string") return id;
  return JSON.stringify(id);
}

export async function markVerified<U extends Authenticatable>(provider: UserProvider<U>, user: U): Promise<void> {
  if (provider.markEmailAsVerified === undefined) {
    throw new Error(
      `\`${userTypeName(user)}\` derives \`MustVerifyEmail\`, so its provider must store verifications: implement \`markEmailAsVerified\` on the user provider`,
    );
  }
  await provider.markEmailAsVerified(user);
}

function userTypeName(user: Authenticatable): string {
  return user.constructor?.name ?? "User";
}
