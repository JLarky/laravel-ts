import type { RequestState } from "../http/state.ts";

/**
 * Per-request session state. Only the `web` group's compiled route touches this map, so an API
 * request never allocates it (`router.ts` `compileRoute`).
 */
export interface WebBag {
  bodyLimit?: number | null;
  uploadLimit?: number | null;
  session?: object;
  /** `EncryptCookies::encrypts`, set while that middleware is outside `StartSession`. */
  encrypts?: (name: string) => boolean;
  queued?: unknown[];
  /** `cookie/mod.rs` `Encrypted`: a value `StartSession` already encrypted for the cookie driver. */
  encrypted?: { name: string; plaintext: string; ciphertext: string };
}

const bags = new WeakMap<RequestState, WebBag>();

export function webBag(state: RequestState): WebBag {
  let bag = bags.get(state);
  if (bag === undefined) {
    bag = {};
    bags.set(state, bag);
  }
  return bag;
}

export function peekBag(state: RequestState): WebBag | undefined {
  return bags.get(state);
}
