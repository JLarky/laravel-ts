/**
 * The request's session (`laravel-rust-http-0.1.4/src/session/mod.rs`).
 *
 * Changes stay in memory until `StartSession` saves them. `get` returns a clone so a reader can
 * touch the session again (`mod.rs:149`). Flash data lives one request past the one that set it
 * (`mod.rs:327-336`).
 */

import { randomBytes } from "node:crypto";
import {
  cloneJson,
  forgetPath,
  getPath,
  insertPath,
  toJson,
  type Json,
  type JsonMap,
} from "./attributes.ts";

export const ID_LENGTH = 40;
const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** `str/random.rs:33`: rejection sampling so the first characters aren't favored. */
export function randomId(length = ID_LENGTH): string {
  let out = "";
  while (out.length < length) {
    for (const byte of randomBytes(64)) {
      if (byte >= 248) continue;
      out += ALPHABET[byte % 62];
      if (out.length === length) return out;
    }
  }
  return out;
}

/** `middleware.rs:302`: 40 ASCII letters or digits, so the id is safe in a file name. */
export function isValidId(id: string): boolean {
  return id.length === ID_LENGTH && /^[0-9A-Za-z]+$/.test(id);
}

export type Write = "existing" | "new";

export interface SavedSession {
  id: string;
  attributes: JsonMap;
  write: Write;
  destroy?: string;
  destroyOthers?: Json;
}

interface Store {
  id: string;
  attributes: JsonMap;
  origin: Write;
  replaced?: string;
  destroyOthers?: Json;
}

export class Session {
  readonly #store: Store;

  private constructor(store: Store) {
    this.#store = store;
  }

  /** `Session::start` (`mod.rs:107`). A missing CSRF token is filled in. */
  static start(id: string, attributes: JsonMap, origin: Write): Session {
    const store: Store = { id, attributes, origin };
    if (getPath(store.attributes, "_token") == null) {
      insertPath(store.attributes, "_token", randomId());
    }
    return new Session(store);
  }

  /** A session id grants the same access as a password, so inspection leaves it out (`mod.rs:405`). */
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "Session {}";
  }

  id(): string {
    return this.#store.id;
  }

  /** `get` (`mod.rs:148`). `undefined` when the key is missing. */
  get(key: string): Json | undefined {
    const value = getPath(this.#store.attributes, key);
    return value === undefined ? undefined : cloneJson(value);
  }

  /**
   * `old` (`mod.rs:166`). The flashed input of a previous submission. Reading it doesn't consume it.
   * TypeScript has no runtime `T`, so the value is returned as JSON and the caller checks it.
   */
  old(path: string): Json | undefined {
    const input = this.get("_old_input");
    if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
    const value = getPath(input, path);
    return value === undefined ? undefined : cloneJson(value);
  }

  /** A non-null value (`mod.rs:174`). */
  has(key: string): boolean {
    const value = getPath(this.#store.attributes, key);
    return value !== undefined && value !== null;
  }

  /** The key is present, even when the value is null (`mod.rs:180`). */
  exists(key: string): boolean {
    return getPath(this.#store.attributes, key) !== undefined;
  }

  /** `put` (`mod.rs:190`). A value that isn't JSON is dropped. */
  put(key: string, value: unknown): void {
    const json = toJson(value);
    if (json !== undefined) insertPath(this.#store.attributes, key, json);
  }

  /** `pull` (`mod.rs:198`). The value stays when `accept` rejects it, matching a failed deserialize. */
  pull(key: string, accept?: (value: Json) => boolean): Json | undefined {
    const value = this.get(key);
    if (value === undefined || value === null) return undefined;
    if (accept !== undefined && !accept(value)) return undefined;
    this.forget(key);
    return value;
  }

  forget(key: string): void {
    forgetPath(this.#store.attributes, key);
  }

  /** Everything except the CSRF token (`mod.rs:213`). */
  flush(): void {
    const token = this.#store.attributes._token;
    for (const key of Object.keys(this.#store.attributes)) delete this.#store.attributes[key];
    if (token !== undefined) this.#store.attributes._token = token;
  }

  all(): JsonMap {
    return cloneJson(this.#store.attributes);
  }

  /** This request and the next one (`mod.rs:227`). */
  flash(key: string, value: unknown): void {
    const json = toJson(value);
    if (json === undefined) return;
    insertPath(this.#store.attributes, key, json);
    this.#updateFlash("new", (keys) => pushUnique(keys, key));
    this.#updateFlash("old", (keys) => {
      const index = keys.indexOf(key);
      if (index !== -1) keys.splice(index, 1);
    });
  }

  /** This request only (`mod.rs:240`). */
  now(key: string, value: unknown): void {
    const json = toJson(value);
    if (json === undefined) return;
    insertPath(this.#store.attributes, key, json);
    this.#updateFlash("old", (keys) => pushUnique(keys, key));
  }

  /** Keep every current flash value for another request (`mod.rs:251`). */
  reflash(): void {
    const old = this.#flashKeys("old");
    this.#updateFlash("new", (keys) => {
      for (const key of old) pushUnique(keys, key);
    });
    this.#updateFlash("old", (keys) => {
      keys.length = 0;
    });
  }

  /** `keep` (`mod.rs:259`). */
  keep(keys: readonly string[]): void {
    this.#updateFlash("new", (list) => {
      for (const key of keys) pushUnique(list, key);
    });
    this.#updateFlash("old", (list) => {
      for (let index = list.length - 1; index >= 0; index--) {
        if (keys.includes(list[index]!)) list.splice(index, 1);
      }
    });
  }

  token(): string {
    const token = this.get("_token");
    return typeof token === "string" ? token : "";
  }

  regenerateToken(): void {
    insertPath(this.#store.attributes, "_token", randomId());
  }

  /** New id and token; the data stays (`mod.rs:293`). The stored id is destroyed on save. */
  regenerate(): void {
    this.#migrate(randomId(), randomId());
  }

  /** Drop the data and the stored id (`mod.rs:307`). */
  invalidate(): void {
    for (const key of Object.keys(this.#store.attributes)) delete this.#store.attributes[key];
    this.#migrate(randomId(), randomId());
  }

  previousUrl(): string | undefined {
    const url = this.get("_previous.url");
    return typeof url === "string" ? url : undefined;
  }

  setPreviousUrl(url: string): void {
    insertPath(this.#store.attributes, "_previous.url", url);
  }

  /** `SessionInternals::destroy_other_sessions` (`mod.rs:76`). */
  destroyOtherSessions(userId: Json): void {
    this.#store.destroyOthers = userId;
  }

  /** `save` (`mod.rs:328`): expire flash data, then hand the payload to the driver. */
  save(): SavedSession {
    for (const key of this.#flashKeys("old")) this.forget(key);
    const fresh = this.#flashKeys("new");
    this.#updateFlash("old", (keys) => {
      keys.length = 0;
      keys.push(...fresh);
    });
    this.#updateFlash("new", (keys) => {
      keys.length = 0;
    });
    const destroy = this.#store.replaced;
    this.#store.replaced = undefined;
    const destroyOthers = this.#store.destroyOthers;
    this.#store.destroyOthers = undefined;
    return {
      id: this.#store.id,
      attributes: cloneJson(this.#store.attributes),
      write: destroy === undefined ? this.#store.origin : "new",
      destroy,
      destroyOthers,
    };
  }

  #migrate(id: string, token: string): void {
    const old = this.#store.id;
    this.#store.id = id;
    this.#store.replaced ??= old;
    insertPath(this.#store.attributes, "_token", token);
  }

  #flashKeys(which: "old" | "new"): string[] {
    const value = getPath(this.#store.attributes, `_flash.${which}`);
    if (!Array.isArray(value)) return [];
    return value.filter((key): key is string => typeof key === "string");
  }

  #updateFlash(which: "old" | "new", update: (keys: string[]) => void): void {
    const keys = this.#flashKeys(which);
    update(keys);
    insertPath(this.#store.attributes, `_flash.${which}`, keys);
  }
}

function pushUnique(keys: string[], key: string): void {
  if (!keys.includes(key)) keys.push(key);
}
