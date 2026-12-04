/**
 * The application's one session guard and its pages (`auth/mod.rs` `AuthConfig`, `Registry`).
 * `Application.withAuth` builds one and stores it on the container. Routes that never ask for
 * it do not resolve it.
 */

import type { Json } from "../session/attributes.ts";
import { formatAuthProblems, Pages, type PageKind } from "./pages.ts";
import {
  type Authenticatable,
  type UserProvider,
  type UserType,
} from "./types.ts";

export type ProviderSource<U extends Authenticatable> =
  | UserProvider<U>
  | (() => UserProvider<U> | Promise<UserProvider<U>>);

interface Slot {
  readonly type: UserType<Authenticatable>;
  readonly resolve: () => Promise<UserProvider<Authenticatable>>;
  readonly idColumn: string;
  readonly verifiesEmail: boolean;
}

export class AuthRegistry {
  readonly pages = new Pages();
  #guard: Slot | undefined;
  /** Problems that stop HTTP from being served. Console commands do not read this. */
  servingProblems: readonly string[] = [];

  /**
   * Register the session guard. A second call throws: an application has one session guard
   * (`AuthConfig::session`).
   */
  session<U extends Authenticatable>(type: UserType<U>, provider: ProviderSource<U>): this {
    if (this.#guard !== undefined) {
      throw new Error(
        `the session guard already logs in \`${this.#guard.type.name}\`: an application has one session guard, so authenticate other users with a \`RequestGuard\``,
      );
    }
    const resolve = typeof provider === "function" ? provider : () => provider;
    const idColumn = typeof provider === "function" ? "id" : provider.idColumn ?? "id";
    this.#guard = {
      type: type as UserType<Authenticatable>,
      resolve: async () => (await resolve()) as UserProvider<Authenticatable>,
      idColumn,
      verifiesEmail: type.hasVerifiedEmail !== undefined,
    };
    return this;
  }

  /** Mark a page. `location` is named in startup errors, the way Rust names the source span. */
  page(kind: PageKind, path: string, location = "the application"): this {
    this.pages.add(kind, path, location);
    return this;
  }

  guard(): Slot | undefined {
    return this.#guard;
  }

  /** The slot for `type`, when that type is the session guard's user. */
  slotFor<U extends Authenticatable>(type: UserType<U>): {
    resolve: () => Promise<UserProvider<U>>;
    idColumn: string;
    verifiesEmail: boolean;
  } | undefined {
    if (this.#guard === undefined || this.#guard.type !== type) return undefined;
    return this.#guard as unknown as {
      resolve: () => Promise<UserProvider<U>>;
      idColumn: string;
      verifiesEmail: boolean;
    };
  }

  /**
   * Conflicts between two pages of one kind fail the application at startup. Missing routes
   * and verification mismatches are returned and stop HTTP only (`foundation` `AuthProblems`).
   */
  finish(routes: readonly string[]): string[] {
    if (this.pages.conflicts.length > 0) {
      throw new Error(formatAuthProblems(this.pages.conflicts));
    }
    const problems = [
      ...this.pages.check(routes),
      ...this.pages.checkVerification(this.#guard?.verifiesEmail === true),
    ];
    this.servingProblems = problems;
    return problems;
  }

  servingMessage(): string {
    return formatAuthProblems(this.servingProblems);
  }
}

export type { Json };
