/**
 * The session guard (`laravel-rust-http-0.1.4/src/auth/guard.rs`).
 *
 * The user is loaded once per request, from the session or, failing that, a `remember_web`
 * cookie. A session or cookie made before the password changed does not log the user in: the
 * fingerprint is an HMAC of the password hash under the application key
 * (`guard.rs` `fingerprint`). Changing the password logs every other device out.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { timingSafeEqual } from "node:crypto";
import { Cookie, parseCookieHeader } from "../cookie/cookie.ts";
import { queueCookie } from "../cookie/encrypt.ts";
import type { Encrypter } from "../crypt/encrypter.ts";
import { hmacSign, hmacVerify } from "../crypt/hmac.ts";
import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import type { RequestState } from "../http/state.ts";
import { check, checkLogin, make, MAX_PASSWORD_BYTES, needsRehash, type Password, type PasswordHash } from "../hash/index.ts";
import { webBag } from "../session/bag.ts";
import { randomId } from "../session/session.ts";
import { Session } from "../session/session.ts";
import type { Json } from "../session/attributes.ts";
import { InvalidInputError, InvalidInput } from "../validation/errors.ts";
import { requireEncrypter } from "../cookie/encrypt.ts";
import type { Ability } from "./policy.ts";
import { AuthRegistry } from "./registry.ts";
import { type Authenticatable, type UserProvider, type UserType, loginField } from "./types.ts";
import { UnauthenticatedError } from "./unauthenticated.ts";

/** The session key of the logged-in user (`auth/mod.rs` `SESSION_KEY`). */
export const SESSION_KEY = "_auth.web";

/** The remember cookie (`guard.rs` `COOKIE`). It lasts 400 days and is encrypted with the others. */
export const REMEMBER_COOKIE = "remember_web";

const TOKEN_LENGTH = 60;

const FAILED = "These credentials do not match our records.";

interface Stored {
  id: Json;
  fingerprint: string;
}

interface Remembered {
  id: Json;
  token: string;
  fingerprint: string;
}

const actingStore = new AsyncLocalStorage<Map<object, Authenticatable>>();
const usersOnRequest = new WeakMap<RequestState, Map<object, Authenticatable>>();
const authOnRequest = new WeakMap<RequestState, Map<object, Auth<Authenticatable>>>();

/**
 * Log this request in as `user` without writing the session (`TestRequest::acting_as`).
 * The session stays a guest's. Call it around `app.handle`.
 */
export function actingAs<U extends Authenticatable, T>(type: UserType<U>, user: U, fn: () => T): T {
  const map = new Map(actingStore.getStore());
  map.set(type, user);
  return actingStore.run(map, fn);
}

/** The user a request guard authenticated for this request (`guard.rs` `RequestUser::insert`). */
export function insertRequestUser<U extends Authenticatable>(request: RequestState, type: UserType<U>, user: U): void {
  let map = usersOnRequest.get(request);
  if (map === undefined) {
    map = new Map();
    usersOnRequest.set(request, map);
  }
  map.set(type, user);
}

export function requestUser<U extends Authenticatable>(request: RequestState, type: UserType<U>): U | undefined {
  const acting = actingStore.getStore()?.get(type);
  if (acting !== undefined) return acting as U;
  return usersOnRequest.get(request)?.get(type) as U | undefined;
}

/** Drop a cached `Auth` so the next one sees a user a request guard just found. */
export function forgetAuth<U extends Authenticatable>(request: RequestState, type: UserType<U>): void {
  authOnRequest.get(request)?.delete(type);
}

function authCache(request: RequestState): Map<object, Auth<Authenticatable>> {
  let map = authOnRequest.get(request);
  if (map === undefined) {
    map = new Map();
    authOnRequest.set(request, map);
  }
  return map;
}

function sessionOn(request: RequestState): Session | undefined {
  const session = webBag(request).session;
  return session instanceof Session ? session : undefined;
}

function same(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sameId(left: Json, right: Json): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function passwordMaterial(user: Authenticatable): string {
  return user.authPassword()?.asString() ?? "";
}

function fingerprintOf(user: Authenticatable, key: Uint8Array): string {
  return hmacSign(key, [passwordMaterial(user)]);
}

function fingerprintMatches(encrypter: Encrypter, user: Authenticatable, fingerprint: string): boolean {
  const material = passwordMaterial(user);
  return encrypter.decodedKeys().some((key) => hmacVerify(key, [material], fingerprint));
}

function readStored(session: Session): Stored | undefined {
  const value = session.get(SESSION_KEY);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (typeof value.fingerprint !== "string" || !("id" in value)) return undefined;
  return { id: value.id as Json, fingerprint: value.fingerprint };
}

function readRemembered(request: RequestState): Remembered | undefined {
  const encrypts = webBag(request).encrypts;
  if (encrypts === undefined || !encrypts(REMEMBER_COOKIE)) return undefined;
  const cookies = parseCookieHeader(request.fetch.headers.get("cookie"));
  let value: string | undefined;
  for (let index = cookies.length - 1; index >= 0; index--) {
    if (cookies[index]?.[0] === REMEMBER_COOKIE) {
      value = cookies[index]?.[1];
      break;
    }
  }
  if (value === undefined) return undefined;
  try {
    const parsed = JSON.parse(value) as Partial<Remembered>;
    if (typeof parsed.token !== "string" || typeof parsed.fingerprint !== "string" || parsed.id === undefined) {
      return undefined;
    }
    return { id: parsed.id, token: parsed.token, fingerprint: parsed.fingerprint };
  } catch {
    return undefined;
  }
}

/**
 * The request's authentication for one user type (`guard.rs` `Auth`).
 * Await {@link PendingLogin} and {@link PendingAttempt}; they do nothing until then.
 */
export class Auth<U extends Authenticatable> {
  readonly #type: UserType<U>;
  readonly #request: RequestState;
  readonly #provider: UserProvider<U> | undefined;
  readonly #session: Session | undefined;
  readonly #encrypter: Encrypter | undefined;
  #user: U | undefined;
  #known: "notyet" | "guest" | "user";
  #loading: Promise<U | undefined> | undefined;
  #rememberToken: string | undefined;
  readonly #remembered: Remembered | undefined;

  private constructor(
    type: UserType<U>,
    request: RequestState,
    provider: UserProvider<U> | undefined,
    session: Session | undefined,
    encrypter: Encrypter | undefined,
    remembered: Remembered | undefined,
    preset: U | undefined,
  ) {
    this.#type = type;
    this.#request = request;
    this.#provider = provider;
    this.#session = session;
    this.#encrypter = encrypter;
    this.#remembered = remembered;
    this.#user = preset;
    this.#known = preset === undefined ? "notyet" : "user";
  }

  /** The request's `Auth`, created on the first call and reused (`guard.rs` `Auth::of`). */
  static async of<U extends Authenticatable>(type: UserType<U>, request?: RequestState): Promise<Auth<U>> {
    const state = request ?? Context.expect("Auth").httpState();
    if (state === undefined) {
      throw new HttpError(500, "authentication needs the application's services");
    }
    const cache = authCache(state);
    const existing = cache.get(type);
    if (existing !== undefined) return existing as unknown as Auth<U>;
    const created = await Auth.#create(type, state);
    const raced = cache.get(type);
    if (raced !== undefined) return raced as unknown as Auth<U>;
    cache.set(type, created as unknown as Auth<Authenticatable>);
    return created;
  }

  static async #create<U extends Authenticatable>(type: UserType<U>, request: RequestState): Promise<Auth<U>> {
    const registry = Context.expect("Auth").services().built(AuthRegistry);
    const slot = registry?.slotFor(type);
    const session = sessionOn(request);
    const preset = requestUser(request, type);

    if (slot !== undefined && session !== undefined) {
      return new Auth(
        type,
        request,
        await slot.resolve(),
        session,
        requireEncrypter(),
        readRemembered(request),
        preset,
      );
    }
    if (preset !== undefined) return new Auth(type, request, undefined, undefined, undefined, undefined, preset);
    if (slot === undefined) {
      throw new HttpError(
        500,
        `no session guard logs in \`${type.name}\`: \`withAuth\` registers the application's one session guard, as in \`auth.session(Users)\`, and a \`RequestGuard\` authenticates other user types`,
      );
    }
    throw new HttpError(
      500,
      "can't authenticate the user: this route has no request guard and no session; add `Authenticate.via` to the route, or move it to the `web` group",
    );
  }

  /** The logged-in user, or `undefined` for a guest. Loaded once per request. */
  async user(): Promise<U | undefined> {
    if (this.#known === "guest") return undefined;
    if (this.#known === "user") return this.#user;
    this.#loading ??= this.#load();
    const user = await this.#loading;
    this.#set(user);
    return user;
  }

  async id(): Promise<Json | undefined> {
    const user = await this.user();
    return user === undefined ? undefined : user.authId();
  }

  async check(): Promise<boolean> {
    return (await this.user()) !== undefined;
  }

  async can<Args extends readonly unknown[]>(method: Ability<U, Args>, ...args: Args): Promise<boolean> {
    return (await method.check(await this.user(), args)).allowed();
  }

  async authorize<Args extends readonly unknown[]>(method: Ability<U, Args>, ...args: Args): Promise<void> {
    (await method.check(await this.user(), args)).authorize();
  }

  /**
   * Check a login without logging in. A failed check takes the same time whether or not the
   * user exists (`guard.rs` `validate`). A hash that {@link needsRehash} is replaced.
   */
  async validate(login: string, password: string | Password): Promise<U | undefined> {
    const provider = this.#stateful("validate").provider;
    const text = typeof password === "string" ? password : password.asString();
    const found = await provider.findForLogin(login);
    const matches = await checkLogin(text, found?.authPassword());
    if (found === undefined || !matches) return undefined;
    const hash = found.authPassword();
    if (hash !== undefined && needsRehash(hash) && byteLength(text) <= MAX_PASSWORD_BYTES) {
      const rehashed = await make(text);
      await provider.updatePassword(found, rehashed);
      return provider.find(found.authId());
    }
    return found;
  }

  /** Log `user` in. Await it, and call {@link PendingLogin.remember} to keep a cookie. */
  login(user: U): PendingLogin<U> {
    return new PendingLogin((remember) => this.#login(user, remember));
  }

  /** Check the credentials and log the matching user in (`guard.rs` `attempt`). */
  attempt(login: string, password: string | Password): PendingAttempt<U> {
    return new PendingAttempt((remember) => this.#attempt(login, password, remember));
  }

  /**
   * Log the user out. The remember token is rotated, so other devices' cookies stop working,
   * and the session is invalidated (`guard.rs` `logout`).
   */
  async logout(): Promise<void> {
    const state = this.#stateful("logout");
    const user = await this.user();
    if (user !== undefined) await state.provider.updateRememberToken(user, randomId(TOKEN_LENGTH));
    this.#forgetRemember(state);
    state.session.invalidate();
    this.#user = undefined;
    this.#known = "guest";
    this.#loading = Promise.resolve(undefined);
    this.#rememberToken = undefined;
  }

  /** Whether `password` matches the logged-in user's. A guest or a user without a password is `false`. */
  async checkPassword(password: string | Password): Promise<boolean> {
    const hash = (await this.user())?.authPassword();
    if (hash === undefined) return false;
    return check(password, hash);
  }

  /**
   * Store a new password. Other sessions and remember cookies stop working. This session
   * continues with a new id (`guard.rs` `update_password`).
   */
  async updatePassword(password: string | Password): Promise<void> {
    const state = this.#stateful("update_password");
    const current = await this.user();
    if (current === undefined) throw new UnauthenticatedError();
    const hash = await make(password);
    await state.provider.updatePassword(current, hash);
    const reloaded = await state.provider.find(current.authId());
    if (reloaded === undefined) {
      await this.logout();
      return;
    }
    this.#startSession(state, reloaded);
    state.session.destroyOtherSessions(reloaded.authId());
    const token = this.#reusableToken(state, reloaded);
    if (token !== undefined) this.#queueRemember(state, reloaded, token);
    this.#set(reloaded);
  }

  async #login(user: U, remember: boolean): Promise<void> {
    const state = this.#stateful("login");
    this.#startSession(state, user);
    if (remember) {
      const existing = user.rememberToken();
      const token = existing !== undefined && existing !== "" ? existing : randomId(TOKEN_LENGTH);
      if (token !== existing) await state.provider.updateRememberToken(user, token);
      this.#queueRemember(state, user, token);
    }
    this.#set(user);
  }

  async #attempt(login: string, password: string | Password, remember: boolean): Promise<U> {
    const user = await this.validate(login, password);
    if (user === undefined) {
      throw new InvalidInputError(new InvalidInput().with(loginField(this.#type), FAILED));
    }
    await this.#login(user, remember);
    return user;
  }

  async #load(): Promise<U | undefined> {
    const state = this.#state();
    if (state === undefined) return undefined;
    const stored = readStored(state.session);
    if (stored !== undefined) {
      const found = await state.provider.find(stored.id);
      if (found !== undefined && fingerprintMatches(state.encrypter, found, stored.fingerprint)) return found;
      state.session.invalidate();
      this.#forgetRemember(state);
      return undefined;
    }
    const remembered = this.#remembered;
    if (remembered === undefined) return undefined;
    const found = await state.provider.find(remembered.id);
    const tokenMatches = found?.rememberToken() !== undefined && same(found.rememberToken() ?? "", remembered.token);
    if (
      found !== undefined
      && tokenMatches
      && fingerprintMatches(state.encrypter, found, remembered.fingerprint)
    ) {
      this.#startSession(state, found);
      this.#rememberToken = remembered.token;
      return found;
    }
    this.#forgetRemember(state);
    return undefined;
  }

  #startSession(state: Stateful<U>, user: U): void {
    state.session.regenerate();
    state.session.put(SESSION_KEY, {
      id: user.authId(),
      fingerprint: fingerprintOf(user, state.encrypter.key()),
    });
  }

  #reusableToken(state: Stateful<U>, user: U): string | undefined {
    if (this.#rememberToken !== undefined) return this.#rememberToken;
    const remembered = this.#remembered;
    if (remembered === undefined) return undefined;
    if (!sameId(remembered.id, user.authId())) return undefined;
    if (user.rememberToken() !== remembered.token) return undefined;
    return remembered.token;
  }

  #queueRemember(state: Stateful<U>, user: U, token: string): void {
    if (webBag(this.#request).encrypts === undefined) {
      throw new HttpError(500, "remember cookies need the EncryptCookies middleware, as in the `web` group");
    }
    const value = JSON.stringify({
      id: user.authId(),
      token,
      fingerprint: fingerprintOf(user, state.encrypter.key()),
    });
    queueCookie(this.#request, new Cookie(REMEMBER_COOKIE, value).forever());
    this.#rememberToken = token;
  }

  #forgetRemember(state: Stateful<U>): void {
    if (this.#remembered === undefined && this.#rememberToken === undefined) return;
    if (webBag(this.#request).encrypts === undefined) return;
    void state;
    queueCookie(this.#request, new Cookie(REMEMBER_COOKIE, "").removal());
  }

  #state(): Stateful<U> | undefined {
    if (this.#provider === undefined || this.#session === undefined || this.#encrypter === undefined) return undefined;
    return { provider: this.#provider, session: this.#session, encrypter: this.#encrypter };
  }

  #stateful(method: string): Stateful<U> {
    const state = this.#state();
    if (state === undefined) {
      throw new HttpError(
        500,
        `\`Auth.${method}\` needs a session guard for \`${this.#type.name}\` and a session, but this request's user came from a request guard`,
      );
    }
    return state;
  }

  #set(user: U | undefined): void {
    this.#user = user;
    this.#known = user === undefined ? "guest" : "user";
    this.#loading = Promise.resolve(user);
  }
}

interface Stateful<U extends Authenticatable> {
  readonly provider: UserProvider<U>;
  readonly session: Session;
  readonly encrypter: Encrypter;
}

/** Awaited to log the user in (`guard.rs` `PendingLogin`). */
export class PendingLogin<U extends Authenticatable> implements PromiseLike<void> {
  #remember = false;
  #promise: Promise<void> | undefined;
  readonly #run: (remember: boolean) => Promise<void>;

  constructor(run: (remember: boolean) => Promise<void>) {
    this.#run = run;
  }

  /** Also keep the user logged in with the `remember_web` cookie. `false` is the default. */
  remember(remember: boolean): this {
    this.#remember = remember;
    return this;
  }

  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    // A thenable's `then` can be adopted more than once. The login runs once.
    this.#promise ??= this.#run(this.#remember);
    return this.#promise.then(onfulfilled, onrejected);
  }
}

/** Awaited to check credentials and log the user in (`guard.rs` `PendingAttempt`). */
export class PendingAttempt<U extends Authenticatable> implements PromiseLike<U> {
  #remember = false;
  #promise: Promise<U> | undefined;
  readonly #run: (remember: boolean) => Promise<U>;

  constructor(run: (remember: boolean) => Promise<U>) {
    this.#run = run;
  }

  remember(remember: boolean): this {
    this.#remember = remember;
    return this;
  }

  then<TResult1 = U, TResult2 = never>(
    onfulfilled?: ((value: U) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    this.#promise ??= this.#run(this.#remember);
    return this.#promise.then(onfulfilled, onrejected);
  }
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}
