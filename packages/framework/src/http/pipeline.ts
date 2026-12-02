import { renderError } from "./response.ts";
import type { RequestState } from "./state.ts";

/**
 * One middleware, matching `http::Middleware`: `handle` receives the request and the rest of the
 * stack. It may pass the request on, change it first, change the response, or skip `next`.
 * A thrown error becomes the response (`pipeline.rs` `Chained`), using the request this middleware
 * was given. The first middleware in a group runs first and wraps the rest.
 */
export interface Middleware {
  readonly name: string;
  handle(request: RequestState, next: Next): Promise<Response>;
}

/** The rest of the stack. Rust's `Next::run`. */
export type Next = (request: RequestState) => Promise<Response>;

/**
 * Compile `middleware` once. The returned function is reused for every request; each call starts
 * a fresh `handle` chain, which is the boxed future Rust allocates per middleware per request.
 * An empty list is `tail` itself, so an empty `api` group adds no frame.
 */
export function compileMiddleware(middleware: readonly Middleware[], tail: Next, api = false): Next {
  let next = tail;
  for (let index = middleware.length - 1; index >= 0; index--) {
    const mw = middleware[index];
    const inner = next;
    next = async (state) => {
      try {
        return await mw.handle(state, inner);
      } catch (error) {
        return renderError(error, state.fetch, api, state.debug);
      }
    };
  }
  return next;
}

/** An ordered middleware list. The first entry runs first. Rust's `MiddlewareGroup`. */
export class MiddlewareGroup {
  readonly entries: Middleware[] = [];

  with(middleware: Middleware): this {
    this.entries.push(middleware);
    return this;
  }

  names(): string[] {
    return this.entries.map((entry) => entry.name);
  }

  get isEmpty(): boolean {
    return this.entries.length === 0;
  }
}
