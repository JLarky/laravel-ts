import { AsyncLocalStorage } from "node:async_hooks";

export const requestContext = new AsyncLocalStorage<Request>();

/** The active request during routing, model binding, and handler execution. */
export function currentRequest(): Request | undefined {
  return requestContext.getStore();
}
