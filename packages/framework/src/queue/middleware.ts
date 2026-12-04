/**
 * `queue/middleware.rs`. The first middleware is outermost (`MiddlewareGroup::run`, `middleware.rs:106`):
 * the list is wrapped from the end, so the first entry runs first and sees the rest.
 *
 * A middleware that returns without calling `next` lets the attempt succeed (`middleware.rs:40`).
 * The job's timeout covers middleware and `handle` together. Middleware do not wrap `failed`.
 */

import type { Attempt } from "./attempt.ts";

/** The rest of the middleware and `handle`. Code after `next()` runs however the rest ends. */
export type Next = () => Promise<void>;

export type MiddlewareFn = (attempt: Attempt, next: Next) => Promise<void> | void;

interface Entry {
  readonly name: string;
  readonly handle: MiddlewareFn;
}

/** `middleware.rs:83` `MiddlewareGroup`. */
export class MiddlewareGroup {
  readonly #entries: Entry[] = [];

  static new(): MiddlewareGroup {
    return new MiddlewareGroup();
  }

  /** Append middleware, so it runs after what is already in the group (`middleware.rs:101`). */
  with(middleware: MiddlewareInput): this {
    this.#entries.push(...flatten(middleware));
    return this;
  }

  /** `middleware.rs:106`. */
  async run(attempt: Attempt, handle: () => Promise<void>): Promise<void> {
    let next: Next = handle;
    for (let index = this.#entries.length - 1; index >= 0; index--) {
      const entry = this.#entries[index]!;
      const inner = next;
      next = () => Promise.resolve(entry.handle(attempt, inner));
    }
    await next();
  }

  names(): string[] {
    return this.#entries.map((entry) => entry.name);
  }

  /** Entries moved into an outer group, as `IntoMiddleware for MiddlewareGroup` does. */
  unwrap(): Entry[] {
    return this.#entries.slice();
  }
}

/** What a job's `middleware` may return: one middleware, a list, a group, or nothing (`middleware.rs:143`). */
export type MiddlewareInput =
  | MiddlewareFn
  | MiddlewareGroup
  | MiddlewareInput[]
  | null
  | undefined
  | false;

export function groupOf(middleware: MiddlewareInput): MiddlewareGroup {
  return MiddlewareGroup.new().with(middleware);
}

function flatten(middleware: MiddlewareInput): Entry[] {
  if (middleware == null || middleware === false) return [];
  if (middleware instanceof MiddlewareGroup) return middleware.unwrap();
  if (Array.isArray(middleware)) return middleware.flatMap((item) => flatten(item));
  const fn = middleware as MiddlewareFn & { middlewareName?: string };
  return [{ name: (fn.middlewareName ?? fn.name) || "middleware", handle: fn }];
}

/** Name a middleware function the way `#[middleware]` names the generated struct. */
export function middleware(name: string, handle: MiddlewareFn): MiddlewareFn {
  const named = handle as MiddlewareFn & { middlewareName?: string };
  named.middlewareName = name;
  return named;
}
