// Session guard, verification, and password resets from `laravel-rust-0.1.4/tests/authentication.rs`.
// Left out of this file: `tracing_policy.rs` (OpenTelemetry, not auth), Inertia, and broadcast channels.
import assert from "node:assert/strict";
import nodeTest from "node:test";
import { MemoryStore, CacheManager } from "../src/cache/index.ts";
import { generateKey } from "../src/crypt/index.ts";
import { Application, type AppConfig } from "../src/foundation/index.ts";
import type { Middleware } from "../src/http/pipeline.ts";
import type { RequestState } from "../src/http/state.ts";
import { HttpError } from "../src/http/index.ts";
import { check, make, PasswordHash } from "../src/hash/index.ts";
import { exclusive, freezeTime, systemNow, travel, unfreeze } from "../src/session/clock.ts";
import { sessionOf } from "../src/session/config.ts";
import { redirectTo } from "../src/session/request.ts";
import { InvalidInput, InvalidInputError } from "../src/validation/errors.ts";
import { requestInput } from "../src/validation/request.ts";
import {
  actingAs,
  Auth,
  Authenticate,
  AuthenticateVia,
  authenticated,
  EmailVerification,
  intended,
  Passwords,
  RedirectIfAuthenticated,
  REMEMBER_COOKIE,
  RequireVerifiedEmail,
  user,
  type Authenticatable,
  type RequestGuard,
  type ResetDelivery,
  type UserProvider,
  type UserType,
} from "../src/auth/index.ts";
import { plainCookie, send, withSession } from "./session-support.ts";

// Clock travel is process-wide. This file shares that queue with the session tests, so its cases
// run one at a time and never observe another test's frozen clock.
function test(name: string, fn: () => unknown): void {
  nodeTest(name, () => exclusive(() => Promise.resolve(fn())));
}

class Account implements Authenticatable {
  id: number;
  email: string;
  password: PasswordHash | undefined;
  token: string | undefined;
  verified: boolean;

  constructor(id: number, email: string, password?: PasswordHash) {
    this.id = id;
    this.email = email;
    this.password = password;
    this.verified = true;
  }

  authId(): number {
    return this.id;
  }

  authPassword(): PasswordHash | undefined {
    return this.password;
  }

  rememberToken(): string | undefined {
    return this.token;
  }

  emailForVerification(): string {
    return this.email;
  }

  hasVerifiedEmail(): boolean {
    return this.verified;
  }
}

class Directory implements UserProvider<Account> {
  readonly byId = new Map<number, Account>();
  finds = 0;
  #next = 1;

  add(email: string, password?: PasswordHash): Account {
    const account = new Account(this.#next, email, password);
    this.#next += 1;
    this.byId.set(account.id, account);
    return account;
  }

  get(email: string): Account {
    const found = [...this.byId.values()].find((account) => account.email === email);
    if (found === undefined) throw new Error(`no user ${email}`);
    return found;
  }

  find(id: number | string): Promise<Account | undefined> {
    this.finds += 1;
    return Promise.resolve(this.byId.get(Number(id)));
  }

  findForLogin(login: string): Promise<Account | undefined> {
    return Promise.resolve([...this.byId.values()].find((account) => account.email === login));
  }

  updatePassword(account: Account, password: PasswordHash): Promise<void> {
    account.password = password;
    return Promise.resolve();
  }

  updateRememberToken(account: Account, token: string): Promise<void> {
    account.token = token;
    return Promise.resolve();
  }

  markEmailAsVerified(account: Account): Promise<void> {
    account.verified = true;
    return Promise.resolve();
  }
}

const Accounts: UserType<Account> = {
  name: "User",
  hasVerifiedEmail: (account) => account.hasVerifiedEmail(),
};

const Members: UserType<Account> = { name: "Member" };

function testConfig(config: AppConfig, cost = 4): AppConfig {
  return {
    ...withSession(config, { driver: "cookie", lottery: { wins: 0, outOf: 1 } }),
    env: "testing",
    url: "http://localhost",
    hashing: { rounds: cost },
    debug: true,
  };
}

async function hashPassword(password: string, cost = 4): Promise<PasswordHash> {
  const app = Application.configure()
    .withConfig((config) => testConfig(config, cost))
    .withRouting((routing) => {
      routing.routes((route) => {
        route.get("/make", async () => new Response((await make(password)).asString()));
      });
    })
    .create();
  return PasswordHash.from(await (await app.handle(new Request("http://localhost/make"))).text());
}

function bearer(directory: Directory): RequestGuard<Account> {
  return {
    async user(request: RequestState): Promise<Account | undefined> {
      const header = request.fetch.headers.get("authorization") ?? "";
      const token = /^Bearer (.+)$/.exec(header)?.[1];
      if (token === undefined) return undefined;
      return directory.findForLogin(token);
    },
  };
}

const askedFirst: Middleware = {
  name: "AskForTheUser",
  async handle(request, next) {
    const current = await user(Accounts, request);
    if (current !== undefined) throw new Error("the session has no user");
    return next(request);
  },
};

function sessionData(app: Application, response: Response): Record<string, unknown> {
  const plain = plainCookie(response, sessionOf(app.config).cookie);
  if (plain === undefined) return {};
  const parsed = JSON.parse(plain) as { data?: Record<string, unknown> };
  return parsed.data ?? {};
}

function fieldError(app: Application, response: Response, field: string): string | undefined {
  const errors = sessionData(app, response).errors;
  if (typeof errors !== "object" || errors === null) return undefined;
  const form = (errors as { default?: Record<string, string[]> }).default;
  return form?.[field]?.[0];
}

const JSON_HEADERS = { accept: "application/json", "content-type": "application/json" };

function form(body: unknown): { headers: Record<string, string>; body: string } {
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

interface Built {
  app: Application;
  users: Directory;
  sent: ResetDelivery<Account> | undefined;
  link: string | undefined;
}

function build(users: Directory, options: { verifying?: boolean; cost?: number } = {}): Built {
  const verifying = options.verifying !== false;
  const type = verifying ? Accounts : Members;
  const box: Built = { app: undefined as unknown as Application, users, sent: undefined, link: undefined };
  const tokens = bearer(users);
  const app = Application.configure()
    .withConfig((config) => testConfig(config, options.cost ?? 4))
    .withAuth((auth) => {
      auth.session(type, users);
      auth.page("login", "/login");
      auth.page("home", "/dashboard");
      auth.page("resetPassword", "/reset-password/{token}");
      if (verifying) {
        auth.page("verificationNotice", "/verify-email");
        auth.page("verifyEmail", "/verify-email/{id}/{hash}");
      }
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/login", () => new Response("Log in")).middleware(new RedirectIfAuthenticated());
        route.post("/login", async (_params, request) => {
          const input = await requestInput(request);
          const password = input.password;
          if (typeof password !== "string" || password === "") {
            throw new InvalidInputError(new InvalidInput().with("password", "The password field is required."));
          }
          const auth = await Auth.of(type);
          await auth.attempt(String(input.email ?? ""), password).remember(input.remember === true);
          return intended("/dashboard");
        });
        route.get("/dashboard", async () => {
          const current = await user(type);
          return new Response(`Hello, ${current?.email ?? "guest"}`);
        }).middleware(new Authenticate());
        route.get("/billing", async () => new Response((await user(type))?.email ?? "guest"));
        route.get("/settings", async () => {
          const current = await user(type);
          return new Response(`Settings for ${current?.email ?? "guest"}`);
        }).middleware(new Authenticate()).middleware(new RequireVerifiedEmail());
        route.get("/verify-email", async () => {
          const current = await user(type);
          return new Response(`Check ${current?.email ?? "guest"} for a verification link`);
        }).middleware(new Authenticate());
        route.post("/verify-email", async () => {
          const current = await user(type);
          if (current === undefined || !("emailForVerification" in current)) throw new HttpError(401, "Unauthenticated.");
          const verification = await EmailVerification.of(Accounts);
          box.link = verification.url(current);
          await verification.sendLink(current, async () => undefined);
          return redirectTo("/verify-email");
        }).middleware(new Authenticate());
        route.get("/verify-email/{id}/{hash}", async () => {
          await (await EmailVerification.of(Accounts)).verify();
          return intended("/dashboard");
        });
        route.get("/whoami", async () => {
          const fromRequest = await user(type);
          const fromAuth = await (await Auth.of(type)).user();
          const again = await user(type);
          return new Response(`${fromRequest?.email} ${fromAuth?.email} ${again?.email}`);
        }).middleware(new Authenticate());
        route.get("/logged-in", async () => new Response(String(await authenticated())));
        route.post("/logout-and-ask", async () => {
          const auth = await Auth.of(type);
          const before = (await user(type))?.email;
          await auth.logout();
          const after = (await user(type))?.email;
          const again = (await auth.user())?.email;
          const show = (value: string | undefined) => (value === undefined ? "None" : `Some("${value}")`);
          return new Response(`${show(before)} ${show(after)} ${show(again)}`);
        });
        route.get("/keyed", async () => new Response(`Hello, ${(await user(type))?.email ?? "guest"}`))
          .middleware(askedFirst)
          .middleware(new AuthenticateVia(type, tokens));
        route.post("/logout", async () => {
          await (await Auth.of(type)).logout();
          return redirectTo("/");
        });
        route.post("/password", async (_params, request) => {
          const input = await requestInput(request);
          const auth = await Auth.of(type);
          if (!(await auth.checkPassword(String(input.current_password ?? "")))) {
            throw new InvalidInputError(new InvalidInput().with("current_password", "The password is incorrect."));
          }
          await auth.updatePassword(String(input.password ?? ""));
          return redirectTo("/dashboard");
        }).middleware(new Authenticate());
        route.post("/password/default", async () => {
          await (await Auth.of(type)).updatePassword("default-password");
          return redirectTo("/dashboard");
        });
        route.get("/projects/{project}/edit", async (params) => {
          const current = await user(type);
          if (current === undefined) throw new HttpError(401, "Unauthenticated.");
          const id = Number(params.project);
          if (id !== 1 && id !== 2) throw new HttpError(404);
          if (current.id !== id) throw new HttpError(403, "This action is unauthorized.");
          return new Response(`Editing project ${id}`);
        }).middleware(new Authenticate());
        route.post("/forgot-password", async (_params, request) => {
          const input = await requestInput(request);
          const passwords = await Passwords.of(type);
          await passwords.sendResetLink(String(input.email ?? ""), async (message) => {
            box.sent = message;
          });
          return redirectTo("/login");
        });
        route.post("/forgot-password-down", async (_params, request) => {
          const input = await requestInput(request);
          await (await Passwords.of(type)).sendResetLink(String(input.email ?? ""), async () => {
            throw new HttpError(503, "mail is down");
          });
          return redirectTo("/login");
        });
        route.get("/reset-password/{token}", (params, request) => {
          const email = new URL(request.url).searchParams.get("email") ?? "";
          return new Response(`${String(params.token)} ${email}`);
        });
        route.post("/reset-password", async (_params, request) => {
          const input = await requestInput(request);
          await (await Passwords.of(type)).reset(String(input.email ?? ""), String(input.token ?? ""), String(input.password ?? ""));
          return redirectTo("/login");
        });
        route.post("/reset-password-and-log-in", async (_params, request) => {
          const input = await requestInput(request);
          const account = await (await Passwords.of(type)).reset(
            String(input.email ?? ""),
            String(input.token ?? ""),
            String(input.password ?? ""),
          );
          await (await Auth.of(type)).login(account);
          return redirectTo("/dashboard");
        });
        route.get("/open", () => new Response("open"));
      });
      routing.api((route) => {
        route.get("/me", async () => new Response(`Hello, ${(await user(type))?.email ?? "guest"}`))
          .middleware(new AuthenticateVia(type, tokens));
        route.get("/logged-in", async () => new Response(String(await authenticated())))
          .middleware(new AuthenticateVia(type, tokens));
        route.post("/logout", async () => {
          await (await Auth.of(type)).logout();
          return new Response(null, { status: 204 });
        }).middleware(new AuthenticateVia(type, tokens));
        route.post("/password", async (_params, request) => {
          const input = await requestInput(request);
          if (!(await (await Auth.of(type)).checkPassword(String(input.current_password ?? "")))) {
            throw new InvalidInputError(new InvalidInput().with("current_password", "The password is incorrect."));
          }
          return new Response(null, { status: 204 });
        }).middleware(new AuthenticateVia(type, tokens));
      });
      routing.routes((route) => {
        route.get("/status", async () => new Response((await user(type))?.email ?? "guest"))
          .middleware(new AuthenticateVia(type, tokens))
          .middleware(new RequireVerifiedEmail());
      });
    })
    .create();
  box.app = app;
  return box;
}

async function taylor(options: { verifying?: boolean; cost?: number; password?: string } = {}): Promise<Built> {
  const users = new Directory();
  const built = build(users, options);
  users.add("taylor@example.com", await hashPassword(options.password ?? "secret-password", options.cost ?? 4));
  return built;
}

async function login(built: Built, password = "secret-password", remember = false, email = "taylor@example.com"): Promise<Response> {
  return send(built.app, "/login", {
    method: "POST",
    ...form({ email, password, remember }),
  });
}

test("a login keeps the session, and a guest is sent to the login page", async () => {
  const built = await taylor();
  const response = await login(built);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "http://localhost/dashboard");
  const stored = (sessionData(built.app, response)._auth as { web?: { id?: number } } | undefined)?.web;
  assert.equal(typeof stored?.id, "number");

  const dashboard = await send(built.app, "/dashboard", { cookiesFrom: response });
  assert.equal(dashboard.status, 200);
  assert.equal(await dashboard.text(), "Hello, taylor@example.com");
  const guest = await send(built.app, "/dashboard");
  assert.equal(guest.status, 302);
  assert.equal(guest.headers.get("location"), "http://localhost/login");
});

test("a failed login redirects back with an error, and JSON gets a 422", async () => {
  const built = await taylor();
  for (const [email, password] of [["taylor@example.com", "wrong-password"], ["nobody@example.com", "secret-password"]] as const) {
    const response = await send(built.app, "/login", {
      method: "POST",
      headers: { ...form({ email, password }).headers, referer: "http://localhost/login" },
      body: form({ email, password }).body,
    });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "http://localhost/login");
    assert.equal(fieldError(built.app, response, "email"), "These credentials do not match our records.");
    const old = sessionData(built.app, response)._old_input as Record<string, unknown>;
    assert.equal(old.email, email);
    assert.equal("password" in old, false);
    const still = await send(built.app, "/dashboard", { cookiesFrom: response });
    assert.equal(still.headers.get("location"), "http://localhost/login");
  }

  const json = await send(built.app, "/login", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ email: "nobody@example.com", password: "secret-password" }),
  });
  assert.equal(json.status, 422);
  const body = await json.json() as { message: string; errors: { email: string[] } };
  assert.equal(body.errors.email[0], "These credentials do not match our records.");
  assert.match(body.message, /credentials do not match/);
});

test("a guest returns to the page they wanted, and a JSON guest gets 401", async () => {
  const built = await taylor();
  const guest = await send(built.app, "/dashboard?tab=billing");
  assert.equal(guest.headers.get("location"), "http://localhost/login");
  const response = await login(built);
  // The intended URL lives on the guest's session, so the login has to carry that cookie.
  const returned = await send(built.app, "/login", {
    method: "POST",
    cookiesFrom: guest,
    ...form({ email: "taylor@example.com", password: "secret-password", remember: false }),
  });
  assert.equal(returned.headers.get("location"), "http://localhost/dashboard?tab=billing");
  const json = await send(built.app, "/dashboard", { headers: { accept: "application/json" } });
  assert.equal(json.status, 401);
  assert.equal((await json.json()).message, "Unauthenticated.");
  void response;
});

test("the request, Auth, and Authenticate share one lookup", async () => {
  const built = await taylor();
  const response = await login(built, "secret-password", true);
  const before = built.users.finds;
  const who = await send(built.app, "/whoami", { cookiesFrom: response });
  assert.equal(await who.text(), "taylor@example.com taylor@example.com taylor@example.com");
  assert.equal(built.users.finds, before + 1);
});

test("logout forgets the user for the rest of the request", async () => {
  const built = await taylor();
  const response = await login(built, "secret-password", true);
  const asked = await send(built.app, "/logout-and-ask", { method: "POST", cookiesFrom: response });
  assert.equal(await asked.text(), 'Some("taylor@example.com") None None');
});

test("a logged-in user skips the login page", async () => {
  const built = await taylor();
  const response = await login(built);
  const home = await send(built.app, "/login", { cookiesFrom: response });
  assert.equal(home.status, 302);
  assert.equal(home.headers.get("location"), "http://localhost/dashboard");
  const guest = await send(built.app, "/login");
  assert.equal(guest.status, 200);
  assert.equal(await guest.text(), "Log in");
});

test("acting as a user does not write the session", async () => {
  const built = await taylor();
  const taylorUser = built.users.get("taylor@example.com");
  const response = await actingAs(Accounts, taylorUser, () => send(built.app, "/billing"));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "taylor@example.com");
  assert.equal(sessionData(built.app, response)._auth, undefined);
});

test("a remember cookie logs the user in until logout rotates it", async () => {
  const built = await taylor();
  const response = await login(built, "secret-password", true);
  const remember = plainCookie(response, REMEMBER_COOKIE);
  assert.ok(remember);
  assert.ok(built.users.get("taylor@example.com").token);

  const remembered = await send(built.app, "/dashboard", {
    headers: { cookie: `${REMEMBER_COOKIE}=${encodeURIComponent(remember)}` },
    plaintext: [[REMEMBER_COOKIE, remember]],
  });
  assert.equal(remembered.status, 200);
  assert.equal(await remembered.text(), "Hello, taylor@example.com");

  const ignored = await send(built.app, "/dashboard", {
    cookiesFrom: remembered,
    headers: { cookie: `${REMEMBER_COOKIE}=${encodeURIComponent("{}")}` },
    plaintext: [[REMEMBER_COOKIE, "{}"]],
  });
  assert.equal(ignored.status, 200);

  const loggedOut = await send(built.app, "/logout", {
    method: "POST",
    headers: { cookie: `${REMEMBER_COOKIE}=${encodeURIComponent(remember)}` },
    plaintext: [[REMEMBER_COOKIE, remember]],
  });
  assert.equal(loggedOut.headers.get("location"), "/");
  assert.match(loggedOut.headers.getSetCookie().find((header) => header.startsWith("remember_web=")) ?? "", /Max-Age=0/i);

  const again = await send(built.app, "/dashboard", {
    headers: { cookie: `${REMEMBER_COOKIE}=${encodeURIComponent(remember)}` },
    plaintext: [[REMEMBER_COOKIE, remember]],
  });
  assert.equal(again.headers.get("location"), "http://localhost/login");
});

test("a session dies after its lifetime and a remember cookie lasts 400 days", async () => {
  const built = await taylor();
  freezeTime();
  try {
    const forgotten = await login(built, "secret-password", false);
    const remembered = await login(built, "secret-password", true);
    const jar = new Map<string, { pair: string; expiresAt: number | undefined }>();
    absorb(jar, remembered);
    travel(3 * 60 * 60 * 1000);
    const expired = await send(built.app, "/dashboard", { headers: { cookie: headerFrom(jarOf(forgotten)) } });
    assert.equal(expired.headers.get("location"), "http://localhost/login");
    const still = await send(built.app, "/dashboard", { headers: { cookie: headerFrom(jar) } });
    assert.equal(still.status, 200, await still.text());
    travel(400 * 24 * 60 * 60 * 1000);
    const gone = await send(built.app, "/dashboard", { headers: { cookie: headerFrom(jar) } });
    assert.equal(gone.headers.get("location"), "http://localhost/login");
  } finally {
    unfreeze();
  }
});

test("logout rotates the remember token other devices still hold", async () => {
  const built = await taylor();
  const laptop = await login(built, "secret-password", true);
  const phone = await login(built, "secret-password", false);
  const response = await send(built.app, "/logout", { method: "POST", cookiesFrom: phone });
  assert.equal(response.headers.get("location"), "/");
  const phoneAgain = await send(built.app, "/dashboard", { cookiesFrom: response });
  assert.equal(phoneAgain.headers.get("location"), "http://localhost/login");
  const remember = plainCookie(laptop, REMEMBER_COOKIE);
  assert.ok(remember);
  const other = await send(built.app, "/dashboard", {
    headers: { cookie: `${REMEMBER_COOKIE}=${encodeURIComponent(remember)}` },
    plaintext: [[REMEMBER_COOKIE, remember]],
  });
  assert.equal(other.headers.get("location"), "http://localhost/login");
});

test("changing a password logs out every other session and remember cookie", async () => {
  const built = await taylor();
  const laptop = await login(built, "secret-password", true);
  const phone = await login(built, "secret-password", false);
  const changed = await send(built.app, "/password", {
    method: "POST",
    cookiesFrom: laptop,
    ...form({ current_password: "secret-password", password: "new-password" }),
  });
  assert.equal(changed.status, 302);
  assert.equal(fieldError(built.app, changed, "email"), undefined);
  assert.equal((await send(built.app, "/dashboard", { cookiesFrom: changed })).status, 200);
  const fresh = plainCookie(changed, REMEMBER_COOKIE);
  assert.ok(fresh);
  assert.equal((await send(built.app, "/dashboard", {
    headers: { cookie: `${REMEMBER_COOKIE}=${encodeURIComponent(fresh)}` },
    plaintext: [[REMEMBER_COOKIE, fresh]],
  })).status, 200);
  assert.equal((await send(built.app, "/dashboard", { cookiesFrom: phone })).headers.get("location"), "http://localhost/login");
  const old = plainCookie(laptop, REMEMBER_COOKIE);
  assert.ok(old);
  assert.equal((await send(built.app, "/dashboard", {
    headers: { cookie: `${REMEMBER_COOKIE}=${encodeURIComponent(old)}` },
    plaintext: [[REMEMBER_COOKIE, old]],
  })).headers.get("location"), "http://localhost/login");
  const stored = built.users.get("taylor@example.com").password ?? "";
  assert.equal(await check("secret-password", stored), false);
  assert.equal(await check("new-password", stored), true);
  const failedLogin = await login(built, "secret-password");
  assert.match(fieldError(built.app, failedLogin, "email") ?? "", /credentials/, "the old password is rejected");
  assert.equal((await login(built, "new-password")).headers.get("location"), "http://localhost/dashboard");
});

test("storing the same password still logs out the other session", async () => {
  const built = await taylor();
  const laptop = await login(built);
  const phone = await login(built);
  const response = await send(built.app, "/password", {
    method: "POST",
    cookiesFrom: laptop,
    ...form({ current_password: "secret-password", password: "secret-password" }),
  });
  assert.equal((await send(built.app, "/dashboard", { cookiesFrom: response })).status, 200);
  assert.equal((await send(built.app, "/dashboard", { cookiesFrom: phone })).headers.get("location"), "http://localhost/login");
});

test("a password changed in the provider logs the session and the remember cookie out", async () => {
  const built = await taylor();
  const response = await login(built, "secret-password", true);
  const account = built.users.get("taylor@example.com");
  account.password = await hashPassword("secret-password");
  assert.equal((await send(built.app, "/dashboard", { cookiesFrom: response })).headers.get("location"), "http://localhost/login");
  account.password = undefined;
  const remember = plainCookie(response, REMEMBER_COOKIE);
  assert.ok(remember);
  const again = await send(built.app, "/dashboard", {
    headers: { cookie: `${REMEMBER_COOKIE}=${encodeURIComponent(remember)}` },
    plaintext: [[REMEMBER_COOKIE, remember]],
  });
  assert.equal(again.headers.get("location"), "http://localhost/login");
});

test("a guest who changes a password or misses a request guard is sent to log in", async () => {
  const built = await taylor();
  const browser = await send(built.app, "/password/default", { method: "POST" });
  assert.equal(browser.headers.get("location"), "http://localhost/login");
  const keyed = await send(built.app, "/keyed");
  assert.equal(keyed.headers.get("location"), "http://localhost/login");
  const json = await send(built.app, "/password/default", { method: "POST", headers: JSON_HEADERS, body: "{}" });
  assert.equal(json.status, 401);
  assert.equal((await json.json()).message, "Unauthenticated.");
});

test("a user without a password cannot log in with one", async () => {
  const users = new Directory();
  const built = build(users);
  users.add("taylor@example.com");
  const empty = await login(built, "");
  assert.equal(fieldError(built.app, empty, "password"), "The password field is required.");
  const wrong = await login(built, "secret-password");
  assert.equal(fieldError(built.app, wrong, "email"), "These credentials do not match our records.");
});

test("a hash from another cost is upgraded when the user logs in", async () => {
  const users = new Directory();
  const built = build(users, { cost: 4 });
  users.add("taylor@example.com", await hashPassword("secret-password", 5));
  const response = await login(built);
  assert.equal(response.headers.get("location"), "http://localhost/dashboard");
  const upgraded = users.get("taylor@example.com").password?.asString() ?? "";
  assert.ok(upgraded.startsWith("$2y$04$"), upgraded);
  assert.equal((await send(built.app, "/dashboard", { cookiesFrom: response })).status, 200);
});

test("the wrong current password is rejected and does not change the hash", async () => {
  const built = await taylor();
  const response = await login(built);
  const before = built.users.get("taylor@example.com").password?.asString();
  const rejected = await send(built.app, "/password", {
    method: "POST",
    cookiesFrom: response,
    ...form({ current_password: "wrong-password", password: "new-password" }),
  });
  assert.equal(rejected.status, 302);
  assert.equal(fieldError(built.app, rejected, "current_password"), "The password is incorrect.");
  assert.equal(built.users.get("taylor@example.com").password?.asString(), before);

  const json = await actingAs(Accounts, built.users.get("taylor@example.com"), () => send(built.app, "/password", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ current_password: "wrong-password", password: "new-password" }),
  }));
  assert.equal(json.status, 422);
  assert.equal((await json.json() as { errors: { current_password: string[] } }).errors.current_password[0], "The password is incorrect.");
  assert.equal(built.users.get("taylor@example.com").password?.asString(), before);
});

test("an owned project redirects a guest and rejects someone else", async () => {
  const built = await taylor();
  built.users.add("jess@example.com");
  const guest = await send(built.app, "/projects/1/edit");
  assert.equal(guest.headers.get("location"), "http://localhost/login");
  const json = await send(built.app, "/projects/1/edit", { headers: { accept: "application/json" } });
  assert.equal(json.status, 401);
  const returned = await send(built.app, "/login", {
    method: "POST",
    cookiesFrom: guest,
    ...form({ email: "taylor@example.com", password: "secret-password" }),
  });
  assert.equal(returned.headers.get("location"), "http://localhost/projects/1/edit");
  const owner = await actingAs(Accounts, built.users.get("taylor@example.com"), () => send(built.app, "/projects/1/edit"));
  assert.equal(await owner.text(), "Editing project 1");
  const other = await actingAs(Accounts, built.users.get("jess@example.com"), () => send(built.app, "/projects/1/edit"));
  assert.equal(other.status, 403);
  const missing = await actingAs(Accounts, built.users.get("taylor@example.com"), () => send(built.app, "/projects/3/edit"));
  assert.equal(missing.status, 404);
});

test("a request guard authenticates without a session", async () => {
  const built = await taylor();
  const hello = await send(built.app, "/api/me", { headers: { authorization: "Bearer taylor@example.com" } });
  assert.equal(hello.status, 200);
  assert.equal(await hello.text(), "Hello, taylor@example.com");
  assert.equal((await send(built.app, "/api/me", { headers: { authorization: "Bearer nobody@example.com" } })).status, 401);
  assert.equal((await send(built.app, "/api/me")).status, 401);
  const acted = await actingAs(Accounts, built.users.get("taylor@example.com"), () => send(built.app, "/api/me"));
  assert.equal(await acted.text(), "Hello, taylor@example.com");
  assert.equal(sessionData(built.app, acted)["_auth.web"], undefined);
});

test("authenticated is false for a guest and true for a request guard or actingAs", async () => {
  const built = await taylor();
  assert.equal(await (await send(built.app, "/logged-in")).text(), "false");
  const acted = await actingAs(Accounts, built.users.get("taylor@example.com"), () => send(built.app, "/logged-in"));
  assert.equal(await acted.text(), "true");
  const bearerOk = await send(built.app, "/api/logged-in", { headers: { authorization: "Bearer taylor@example.com" } });
  assert.equal(await bearerOk.text(), "true");
});

test("a request guard replaces a guest found earlier in the request", async () => {
  const built = await taylor();
  const response = await send(built.app, "/keyed", { headers: { authorization: "Bearer taylor@example.com" } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "Hello, taylor@example.com");
});

test("session logout fails when the user came from a request guard", async () => {
  const built = await taylor();
  const response = await send(built.app, "/api/logout", {
    method: "POST",
    headers: { authorization: "Bearer taylor@example.com" },
  });
  assert.equal(response.status, 500);
  assert.match(await response.text(), /needs a session guard/);
});

test("checkPassword on a request guard does not change the hash", async () => {
  const built = await taylor();
  const before = built.users.get("taylor@example.com").password?.asString();
  const ok = await send(built.app, "/api/password", {
    method: "POST",
    headers: { ...JSON_HEADERS, authorization: "Bearer taylor@example.com" },
    body: JSON.stringify({ current_password: "secret-password", password: "new-password" }),
  });
  assert.equal(ok.status, 204);
  const wrong = await send(built.app, "/api/password", {
    method: "POST",
    headers: { ...JSON_HEADERS, authorization: "Bearer taylor@example.com" },
    body: JSON.stringify({ current_password: "wrong-password", password: "new-password" }),
  });
  assert.equal(wrong.status, 422);
  assert.equal((await wrong.json() as { errors: { current_password: string[] } }).errors.current_password[0], "The password is incorrect.");
  assert.equal(built.users.get("taylor@example.com").password?.asString(), before);
});

test("a route that does not opt in never looks the user up", async () => {
  const built = await taylor();
  const before = built.users.finds;
  assert.equal((await send(built.app, "/open")).status, 200);
  assert.equal(built.users.finds, before);
});

test("an unverified user verifies from a signed link and lands on the page they wanted", async () => {
  const built = await taylor();
  const account = built.users.get("taylor@example.com");
  account.verified = false;
  const session = await login(built);
  const settings = await send(built.app, "/settings?tab=profile", { cookiesFrom: session });
  assert.equal(settings.headers.get("location"), "http://localhost/verify-email");
  const json = await send(built.app, "/settings", { cookiesFrom: session, headers: { accept: "application/json" } });
  assert.equal(json.status, 403);
  assert.match(await json.text(), /Your email address is not verified/);

  const sent = await send(built.app, "/verify-email", { method: "POST", cookiesFrom: session });
  assert.equal(sent.status, 302);
  const link = built.link ?? "";
  assert.ok(link.includes("/verify-email/1/"), link);
  const path = new URL(link).pathname + new URL(link).search;
  const opened = await send(built.app, path, { cookiesFrom: settings });
  assert.equal(opened.headers.get("location"), "http://localhost/settings?tab=profile");
  assert.equal(account.verified, true);
  assert.equal((await send(built.app, "/settings", { cookiesFrom: session })).status, 200);

  const again = await send(built.app, path, { cookiesFrom: session });
  assert.equal(again.headers.get("location"), "http://localhost/dashboard");
});

test("a guest who opens a verification link logs in and comes back to it", async () => {
  const built = await taylor();
  const account = built.users.get("taylor@example.com");
  account.verified = false;
  const session = await login(built);
  await send(built.app, "/verify-email", { method: "POST", cookiesFrom: session });
  const link = built.link ?? "";
  const path = `${new URL(link).pathname}${new URL(link).search}`;
  const guest = await send(built.app, path);
  assert.equal(guest.headers.get("location"), "http://localhost/login");
  assert.equal(account.verified, false);
  const response = await send(built.app, "/login", {
    method: "POST",
    cookiesFrom: guest,
    ...form({ email: "taylor@example.com", password: "secret-password" }),
  });
  assert.equal(response.headers.get("location"), link);
  const opened = await send(built.app, path, { cookiesFrom: response });
  assert.equal(opened.headers.get("location"), "http://localhost/dashboard");
  assert.equal(account.verified, true);
});

test("a verification link fails when it is changed, expired, or for someone else", async () => {
  const built = await taylor();
  const taylorUser = built.users.get("taylor@example.com");
  taylorUser.verified = false;
  const jess = built.users.add("jess@example.com");
  jess.verified = false;
  const session = await login(built);
  await send(built.app, "/verify-email", { method: "POST", cookiesFrom: session });
  const link = built.link ?? "";
  const url = new URL(link);
  const changed = `/verify-email/2/${url.pathname.split("/").pop()}${url.search}`;
  const tampered = await actingAs(Accounts, jess, () => send(built.app, changed));
  assert.equal(tampered.status, 403);
  assert.match(await tampered.text(), /Invalid signature/);

  const someoneElse = await actingAs(Accounts, jess, () => send(built.app, `${url.pathname}${url.search}`));
  assert.equal(someoneElse.status, 403);
  assert.match(await someoneElse.text(), /This verification link is invalid/);

  taylorUser.email = "otwell@example.com";
  const moved = await actingAs(Accounts, taylorUser, () => send(built.app, `${url.pathname}${url.search}`));
  assert.equal(moved.status, 403);
  assert.match(await moved.text(), /This verification link is invalid/);

  taylorUser.email = "taylor@example.com";
  freezeTime();
  try {
    travel(61 * 60 * 1000);
    const expired = await actingAs(Accounts, taylorUser, () => send(built.app, `${url.pathname}${url.search}`));
    assert.equal(expired.status, 403);
    assert.match(await expired.text(), /This link has expired/);
  } finally {
    unfreeze();
  }
  assert.equal(taylorUser.verified, false);
  assert.equal(jess.verified, false);
});

test("a user type that does not verify email passes RequireVerifiedEmail", async () => {
  const users = new Directory();
  const member = users.add("member@example.com");
  member.id = 7;
  const app = Application.configure()
    .withConfig((config) => testConfig(config))
    .withAuth((auth) => {
      auth.session(Members, users);
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/settings", async () => new Response(`Settings for ${(await user(Members))?.id}`))
          .middleware(new Authenticate())
          .middleware(new RequireVerifiedEmail());
      });
    })
    .create();
  const response = await actingAs(Members, member, () => send(app, "/settings"));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "Settings for 7");
});

test("verification pages and the derive have to agree before HTTP is served", async () => {
  const users = new Directory();
  const mismatched = Application.configure()
    .withConfig((config) => testConfig(config))
    .withAuth((auth) => {
      auth.session(Members, users);
      auth.page("login", "/login");
      auth.page("verificationNotice", "/verify-email", "notice");
      auth.page("verifyEmail", "/verify-email/{id}/{hash}", "verify");
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/login", () => new Response("Log in"));
        route.get("/verify-email", () => new Response("notice"));
        route.get("/verify-email/{id}/{hash}", () => new Response("verify"));
      });
    })
    .create();
  const blocked = await send(mismatched, "/login");
  assert.equal(blocked.status, 500);
  const body = await blocked.text();
  assert.match(body, /#\[laravel::auth::page\(verify_email\)\]/);
  assert.match(body, /#\[laravel::auth::page\(verification_notice\)\]/);
  assert.match(body, /derive `MustVerifyEmail` for the user type/);

  const missingHash = Application.configure()
    .withConfig((config) => testConfig(config))
    .withAuth((auth) => {
      auth.session(Accounts, users);
      auth.page("verifyEmail", "/verify-email/{id}");
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/verify-email/{id}", () => new Response("verify"));
      });
    })
    .create();
  assert.match(await (await send(missingHash, "/verify-email/1")).text(), /needs the `\{hash\}` parameter/);

  const ready = Application.configure()
    .withConfig((config) => testConfig(config))
    .withAuth((auth) => {
      auth.session(Accounts, users);
      auth.page("login", "/login");
      auth.page("verifyEmail", "/verify-email/{id}/{hash}");
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/login", () => new Response("Log in"));
        route.get("/verify-email/{id}/{hash}", () => new Response("verify"));
      });
    })
    .create();
  assert.equal((await send(ready, "/login")).status, 200);

  const withoutPages = Application.configure()
    .withConfig((config) => testConfig(config))
    .withAuth((auth) => {
      auth.session(Accounts, users);
    })
    .create();
  await assert.rejects(() => withoutPages.runCli(["migrate"]), /No migrations were registered/);
  assert.match(
    await (await send(withoutPages, "/login")).text(),
    /derives `MustVerifyEmail`, so verification links need a page to open/,
  );
});

test("two pages of one kind fail at startup, and a second session guard does too", () => {
  const users = new Directory();
  assert.throws(
    () => Application.configure()
      .withConfig((config) => testConfig(config))
      .withAuth((auth) => {
        auth.session(Accounts, users);
        auth.page("login", "/login", "first");
        auth.page("login", "/sign-in", "second");
      })
      .create(),
    /are both marked/,
  );
  assert.throws(
    () => Application.configure()
      .withConfig((config) => testConfig(config))
      .withAuth((auth) => {
        auth.session(Accounts, users);
        auth.session(Members, users);
      })
      .create(),
    /the session guard already logs in/,
  );
});

test("a reset link works once, including an email with a plus sign", async () => {
  const built = await taylor();
  const first = await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
  assert.equal(first.status, 302);
  const message = built.sent;
  assert.ok(message);
  assert.equal(message.subject, "Reset your password");
  assert.equal(message.minutes, 60);
  assert.match(message.url, /\/reset-password\//);
  assert.match(message.url, /email=taylor%40example\.com/);
  const url = new URL(message.url);
  const page = await send(built.app, `${url.pathname}${url.search}`);
  assert.equal(await page.text(), `${message.token} taylor@example.com`);

  const response = await send(built.app, "/reset-password", {
    method: "POST",
    ...form({ token: message.token, email: "taylor@example.com", password: "new-password" }),
  });
  assert.equal(response.headers.get("location"), "/login");
  assert.equal(fieldError(built.app, response, "email"), undefined);
  const stored = built.users.get("taylor@example.com").password ?? "";
  assert.equal(await check("secret-password", stored), false);
  assert.equal(await check("new-password", stored), true);
  const failedReset = await login(built, "secret-password");
  assert.match(fieldError(built.app, failedReset, "email") ?? "", /credentials/, "the old password is rejected");
  assert.equal((await login(built, "new-password")).headers.get("location"), "http://localhost/dashboard");
  const reused = await send(built.app, "/reset-password", {
    method: "POST",
    ...form({ token: message.token, email: "taylor@example.com", password: "another-password" }),
  });
  assert.equal(fieldError(built.app, reused, "email"), "This password reset token is invalid.");

  built.users.add("jess+reset@example.com");
  await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "jess+reset@example.com" }) });
  const plus = built.sent;
  assert.ok(plus);
  assert.match(plus.url, /email=jess%2Breset%40example\.com/);
  const plusPage = await send(built.app, `${new URL(plus.url).pathname}${new URL(plus.url).search}`);
  assert.equal(await plusPage.text(), `${plus.token} jess+reset@example.com`);
  const reset = await send(built.app, "/reset-password", {
    method: "POST",
    ...form({ token: plus.token, email: "jess+reset@example.com", password: "new-password" }),
  });
  assert.equal(fieldError(built.app, reset, "email"), undefined);
  assert.ok(built.users.get("jess+reset@example.com").password);
});

test("an unknown email gets the same redirect and no link", async () => {
  const built = await taylor();
  const known = await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
  const knownSent = built.sent;
  const unknown = await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "nobody@example.com" }) });
  assert.equal(known.status, 302);
  assert.equal(unknown.headers.get("location"), known.headers.get("location"));
  assert.equal(fieldError(built.app, unknown, "email"), undefined);
  assert.equal(built.sent, knownSent);
});

test("a new reset link waits a minute, then replaces the old one", async () => {
  const built = await taylor();
  freezeTime();
  try {
    await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
    const first = built.sent?.token;
    assert.ok(first);
    travel(59_200);
    await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
    assert.equal(built.sent?.token, first);
    travel(2_000);
    await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
    const second = built.sent?.token;
    assert.ok(second);
    assert.notEqual(second, first);
    const old = await send(built.app, "/reset-password", {
      method: "POST",
      ...form({ token: first, email: "taylor@example.com", password: "new-password" }),
    });
    assert.equal(fieldError(built.app, old, "email"), "This password reset token is invalid.");
    const fresh = await send(built.app, "/reset-password", {
      method: "POST",
      ...form({ token: second, email: "taylor@example.com", password: "new-password" }),
    });
    assert.equal(fieldError(built.app, fresh, "email"), undefined);
  } finally {
    unfreeze();
  }
});

test("a reset link expires after an hour", async () => {
  const built = await taylor();
  freezeTime();
  try {
    await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
    const token = built.sent?.token ?? "";
    travel(59 * 60 * 1000);
    const soon = await send(built.app, "/reset-password", {
      method: "POST",
      ...form({ token, email: "taylor@example.com", password: "new-password" }),
    });
    assert.equal(fieldError(built.app, soon, "email"), undefined);

    await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
    const next = built.sent?.token ?? "";
    travel(61 * 60 * 1000);
    const expired = await send(built.app, "/reset-password", {
      method: "POST",
      ...form({ token: next, email: "taylor@example.com", password: "newer-password" }),
    });
    assert.equal(fieldError(built.app, expired, "email"), "This password reset token is invalid.");
  } finally {
    unfreeze();
  }
});

test("a token works only with its email, and a wrong guess does not spend it", async () => {
  const built = await taylor();
  built.users.add("jess@example.com");
  await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
  const token = built.sent?.token ?? "";
  await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "jess@example.com" }) });
  const someone = await send(built.app, "/reset-password", {
    method: "POST",
    ...form({ token, email: "jess@example.com", password: "new-password" }),
  });
  assert.equal(fieldError(built.app, someone, "email"), "This password reset token is invalid.");
  const wrong = await send(built.app, "/reset-password", {
    method: "POST",
    ...form({ token: "not-the-token", email: "taylor@example.com", password: "new-password" }),
  });
  assert.equal(fieldError(built.app, wrong, "email"), "This password reset token is invalid.");
  assert.equal(built.users.get("jess@example.com").password, undefined);
  const ok = await send(built.app, "/reset-password", {
    method: "POST",
    ...form({ token, email: "taylor@example.com", password: "new-password" }),
  });
  assert.equal(fieldError(built.app, ok, "email"), undefined);
});

test("changing the email invalidates the reset link", async () => {
  const built = await taylor();
  await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
  const token = built.sent?.token ?? "";
  built.users.get("taylor@example.com").email = "otwell@example.com";
  for (const email of ["taylor@example.com", "otwell@example.com"]) {
    const response = await send(built.app, "/reset-password", {
      method: "POST",
      ...form({ token, email, password: "new-password" }),
    });
    assert.equal(fieldError(built.app, response, "email"), "This password reset token is invalid.", email);
  }
});

test("reset links need a reset page, and a failed send can be retried immediately", async () => {
  const users = new Directory();
  users.add("taylor@example.com", await hashPassword("secret-password"));
  const app = Application.configure()
    .withConfig((config) => testConfig(config))
    .withAuth((auth) => {
      auth.session(Members, users);
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.post("/forgot-password", async () => {
          await (await Passwords.of(Members)).sendResetLink("taylor@example.com", async () => undefined);
          return new Response("sent");
        });
      });
    })
    .create();
  const missing = await send(app, "/forgot-password", { method: "POST", headers: { accept: "application/json" } });
  assert.equal(missing.status, 500);
  assert.match(await missing.text(), /reset links need a page to open/);

  const built = await taylor();
  const down = await send(built.app, "/forgot-password-down", { method: "POST", ...form({ email: "taylor@example.com" }) });
  assert.equal(down.status, 503);
  const again = await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
  assert.ok(built.sent);
  assert.equal(again.status, 302);
});

test("resetting a password logs out every other session and remember cookie", async () => {
  const built = await taylor();
  const laptop = await login(built, "secret-password", true);
  await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
  const token = built.sent?.token ?? "";
  const response = await send(built.app, "/reset-password-and-log-in", {
    method: "POST",
    ...form({ token, email: "taylor@example.com", password: "new-password" }),
  });
  assert.equal(response.headers.get("location"), "/dashboard");
  assert.equal((await send(built.app, "/dashboard", { cookiesFrom: response })).status, 200);
  assert.equal((await send(built.app, "/dashboard", { cookiesFrom: laptop })).headers.get("location"), "http://localhost/login");
  const remember = plainCookie(laptop, REMEMBER_COOKIE);
  assert.ok(remember);
  const old = await send(built.app, "/dashboard", {
    headers: { cookie: `${REMEMBER_COOKIE}=${encodeURIComponent(remember)}` },
    plaintext: [[REMEMBER_COOKIE, remember]],
  });
  assert.equal(old.headers.get("location"), "http://localhost/login");
});

test("a reset link keeps working after the application key rotates", async () => {
  const users = new Directory();
  users.add("taylor@example.com");
  const shared = new MemoryStore();
  const oldKey = generateKey();
  const first = keyed(users, oldKey, []);
  first.services().built(CacheManager)?.addStore("memory", shared);
  await send(first, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
  const sent = await capture(first, users);
  const second = keyed(users, generateKey(), [oldKey]);
  second.services().built(CacheManager)?.addStore("memory", shared);
  const response = await send(second, "/reset-password", {
    method: "POST",
    ...form({ token: sent.token, email: "taylor@example.com", password: "new-password" }),
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/login");
  assert.equal(await check("new-password", users.get("taylor@example.com").password ?? ""), true);
});

test("two resets of one token let one of them through", async () => {
  const built = await taylor();
  await send(built.app, "/forgot-password", { method: "POST", ...form({ email: "taylor@example.com" }) });
  const token = built.sent?.token ?? "";
  const [first, second] = await Promise.all([
    send(built.app, "/reset-password", { method: "POST", ...form({ token, email: "taylor@example.com", password: "first-password" }) }),
    send(built.app, "/reset-password", { method: "POST", ...form({ token, email: "taylor@example.com", password: "second-password" }) }),
  ]);
  const errors = [fieldError(built.app, first, "email"), fieldError(built.app, second, "email")];
  assert.equal(errors.filter((error) => error === undefined).length, 1, JSON.stringify(errors));
});

test("a missing account takes about as long to reject as a real one", async () => {
  const built = await taylor({ cost: 6 });
  const fail = async (email: string): Promise<number> => {
    const started = performance.now();
    await send(built.app, "/login", { method: "POST", ...form({ email, password: "wrong-password" }) });
    return performance.now() - started;
  };
  let missing = Number.POSITIVE_INFINITY;
  let existing = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 2; i++) {
    missing = Math.min(missing, await fail("nobody@example.com"));
    existing = Math.min(existing, await fail("taylor@example.com"));
  }
  assert.ok(existing > missing / 2, `existing ${existing}ms, missing ${missing}ms`);
});

function absorb(jar: Map<string, { pair: string; expiresAt: number | undefined }>, response: Response): void {
  const now = systemNow();
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(";")[0]?.trim();
    if (pair === undefined || pair === "") continue;
    const name = pair.slice(0, pair.indexOf("="));
    const maxAge = /(?:^|;\s*)max-age=(-?\d+)/i.exec(header);
    const expiresAt = maxAge ? now + Number(maxAge[1]) * 1000 : undefined;
    if (expiresAt !== undefined && expiresAt <= now) jar.delete(name);
    else jar.set(name, { pair, expiresAt });
  }
}

function jarOf(response: Response): Map<string, { pair: string; expiresAt: number | undefined }> {
  const jar = new Map<string, { pair: string; expiresAt: number | undefined }>();
  absorb(jar, response);
  return jar;
}

function headerFrom(jar: Map<string, { pair: string; expiresAt: number | undefined }>): string {
  const now = systemNow();
  return [...jar.values()].flatMap((cookie) => (cookie.expiresAt !== undefined && cookie.expiresAt <= now ? [] : [cookie.pair])).join("; ");
}

function keyed(users: Directory, key: string, previous: string[]): Application {
  let sent: ResetDelivery<Account> | undefined;
  const app = Application.configure()
    .withConfig((config) => ({ ...testConfig(config), key, previousKeys: previous }))
    .withAuth((auth) => {
      auth.session(Members, users);
      auth.page("resetPassword", "/reset-password/{token}");
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/reset-password/{token}", () => new Response("reset"));
        route.post("/forgot-password", async (_params, request) => {
          const input = await requestInput(request);
          await (await Passwords.of(Members)).sendResetLink(String(input.email ?? ""), async (message) => {
            sent = message;
          });
          return redirectTo("/login");
        });
        route.post("/reset-password", async (_params, request) => {
          const input = await requestInput(request);
          await (await Passwords.of(Members)).reset(String(input.email ?? ""), String(input.token ?? ""), String(input.password ?? ""));
          return redirectTo("/login");
        });
        route.get("/sent", () => new Response(sent?.token ?? ""));
      });
    })
    .create();
  void sent;
  return app;
}

async function capture(app: Application, _users: Directory): Promise<{ token: string }> {
  const response = await send(app, "/sent");
  return { token: await response.text() };
}
