/**
 * Cache failures. `UnusableValueError` is an error about the value itself (not an integer, overflow).
 * A failover store returns it instead of trying the next store (`store.rs:441-448`).
 */

export class CacheError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CacheError";
  }
}

/** `store.rs::UnusableValue`: the store works, so failover must not skip it. */
export class UnusableValueError extends CacheError {
  constructor(message: string) {
    super(message);
    this.name = "UnusableValueError";
  }
}
