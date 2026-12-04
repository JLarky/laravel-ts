/**
 * Policies (`laravel-rust-http-0.1.4/src/auth/policy.rs`).
 *
 * Rust's `#[policy]` turns methods into {@link Ability} values. {@link Access} is the decision.
 * {@link Gate} is `Authorizable`: `allows` is `can`, `denies` is its opposite, and `authorize`
 * throws the 403 (or the denial's own status). A method that does not accept guests denies a
 * guest without running. `before` runs only when there is a user: `true` allows, `false` denies,
 * and `undefined` lets the method decide.
 */

import { HttpError } from "../http/response.ts";

const UNAUTHORIZED = "This action is unauthorized.";

type Denial =
  | { readonly kind: "forbidden"; readonly message: string }
  | { readonly kind: "status"; readonly status: number };

/** A policy's decision (`policy.rs` `Access`). */
export class Access {
  readonly #denial: Denial | undefined;

  private constructor(denial: Denial | undefined) {
    this.#denial = denial;
  }

  static allow(): Access {
    return new Access(undefined);
  }

  static deny(message: string): Access {
    return new Access({ kind: "forbidden", message });
  }

  /** Deny with `status` and that status's own reason phrase (`Access::deny_with_status`). */
  static denyWithStatus(status: number): Access {
    return new Access({ kind: "status", status });
  }

  static denyAsNotFound(): Access {
    return Access.denyWithStatus(404);
  }

  /** `bool` becomes an allow, or a 403 with "This action is unauthorized." */
  static from(allowed: boolean): Access {
    return allowed ? Access.allow() : Access.deny(UNAUTHORIZED);
  }

  allowed(): boolean {
    return this.#denial === undefined;
  }

  /** Throws the denial. An allow returns. */
  authorize(): void {
    const denial = this.#denial;
    if (denial === undefined) return;
    if (denial.kind === "forbidden") throw new HttpError(403, denial.message);
    throw new HttpError(denial.status);
  }
}

export type Decision = boolean | Access;

export type Before<U> = (user: U, ability: string) => boolean | undefined | Promise<boolean | undefined>;

/**
 * A policy method. `guest` means the method takes `Option<&User>` and runs for guests.
 * `Args` is the method's other arguments.
 */
export class Ability<U, Args extends readonly unknown[] = readonly unknown[]> {
  readonly name: string;
  readonly guest: boolean;
  #before: Before<U> | undefined;
  readonly #call: (user: U | undefined, ...args: Args) => Decision | Promise<Decision>;

  constructor(
    name: string,
    guest: boolean,
    call: (user: U | undefined, ...args: Args) => Decision | Promise<Decision>,
    before?: Before<U>,
  ) {
    this.name = name;
    this.guest = guest;
    this.#call = call;
    this.#before = before;
  }

  /** Attach the policy's `before` hook. The same hook is shared by every ability of a policy. */
  setBefore(before: Before<U>): this {
    this.#before = before;
    return this;
  }

  async check(user: U | undefined, args: Args): Promise<Access> {
    if (user === undefined && !this.guest) return Access.from(false);
    if (user !== undefined && this.#before !== undefined) {
      const decision = await this.#before(user, this.name);
      if (decision !== undefined) return Access.from(decision);
    }
    const result = await this.#call(user, ...args);
    return result instanceof Access ? result : Access.from(result);
  }
}

/** A method that requires a user. Guests are denied without calling `call`. */
export function ability<U, Args extends readonly unknown[] = []>(
  name: string,
  call: (user: U, ...args: Args) => Decision | Promise<Decision>,
): Ability<U, Args> {
  return new Ability<U, Args>(name, false, (user, ...args) => call(user as U, ...args));
}

/** A method that also runs for guests, with `user` undefined. */
export function guestAbility<U, Args extends readonly unknown[] = []>(
  name: string,
  call: (user: U | undefined, ...args: Args) => Decision | Promise<Decision>,
): Ability<U, Args> {
  return new Ability(name, true, call);
}

/** Put one `before` on every ability, the way `#[policy]` shares the impl's `before`. */
export function withBefore<U>(
  before: Before<U>,
  abilities: Record<string, { setBefore(before: Before<U>): unknown }>,
): void {
  for (const value of Object.values(abilities)) value.setBefore(before);
}

async function decide<U, Args extends readonly unknown[]>(
  user: U | undefined,
  method: Ability<U, Args>,
  args: Args,
): Promise<Access> {
  return method.check(user, args);
}

/**
 * `Authorizable` (`policy.rs`). Any value can be checked; the user type is not special.
 * `allows` is `can`. `denies` is the opposite. `authorize` throws the denial.
 */
export const Gate = {
  async allows<U, Args extends readonly unknown[]>(
    user: U,
    method: Ability<U, Args>,
    ...args: Args
  ): Promise<boolean> {
    return (await decide(user, method, args)).allowed();
  },

  async denies<U, Args extends readonly unknown[]>(
    user: U,
    method: Ability<U, Args>,
    ...args: Args
  ): Promise<boolean> {
    return !(await Gate.allows(user, method, ...args));
  },

  async authorize<U, Args extends readonly unknown[]>(
    user: U,
    method: Ability<U, Args>,
    ...args: Args
  ): Promise<void> {
    (await decide(user, method, args)).authorize();
  },
};

/** `Authorizable::can` for a value that is already in hand. */
export function can<U, Args extends readonly unknown[]>(
  user: U,
  method: Ability<U, Args>,
  ...args: Args
): Promise<boolean> {
  return Gate.allows(user, method, ...args);
}

/** `Authorizable::authorize`. */
export function authorize<U, Args extends readonly unknown[]>(
  user: U,
  method: Ability<U, Args>,
  ...args: Args
): Promise<void> {
  return Gate.authorize(user, method, ...args);
}
