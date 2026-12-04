/**
 * Authentication and authorization.
 *
 * Port of `laravel-rust-http-0.1.4/src/auth` and the password reset broker in
 * `laravel-rust-0.1.4/src/auth/passwords.rs`. Password hashing lives in `../hash`.
 * Nothing here runs unless a route opts into the middleware or a handler asks for `Auth`.
 */

export { AuthRegistry } from "./registry.ts";
export type { ProviderSource } from "./registry.ts";
export { Pages, formatAuthProblems } from "./pages.ts";
export type { PageKind } from "./pages.ts";
export {
  actingAs,
  Auth,
  forgetAuth,
  insertRequestUser,
  PendingAttempt,
  PendingLogin,
  REMEMBER_COOKIE,
  requestUser,
  SESSION_KEY,
} from "./guard.ts";
export {
  Authenticate,
  AuthenticateVia,
  RedirectIfAuthenticated,
  RequireVerifiedEmail,
} from "./middleware.ts";
export { UnauthenticatedError } from "./unauthenticated.ts";
export { absolute, intended, INTENDED, rememberIntended } from "./intended.ts";
export { Access, Ability, ability, authorize, can, Gate, guestAbility, withBefore } from "./policy.ts";
export type { Before, Decision } from "./policy.ts";
export { authenticated, user } from "./request.ts";
export { emailHash, EmailVerification, InvalidVerificationLink } from "./verification.ts";
export type { VerificationMessage } from "./verification.ts";
export { Passwords } from "./passwords.ts";
export type { ResetDelivery } from "./passwords.ts";
export { InvalidSignature, temporarySignedUrl, verifySignature } from "./signed.ts";
export { idString, loginField, markVerified } from "./types.ts";
export type { Authenticatable, MustVerifyEmail, RequestGuard, UserProvider, UserType } from "./types.ts";
