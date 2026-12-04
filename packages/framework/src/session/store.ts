/**
 * Session stores (`laravel-rust-http-0.1.4/src/session/store.rs`).
 *
 * `write: "existing"` updates a session the request read, and does nothing when that id was
 * destroyed since (`store.rs:254`). `write: "new"` creates or overwrites. Payloads are the JSON
 * text `StartSession` encoded, already encrypted when `SESSION_ENCRYPT` is on.
 *
 * The Redis store (`session/redis.rs`) is not ported.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Json } from "./attributes.ts";
import { systemNow } from "./clock.ts";

export type Write = "existing" | "new";

/** Who a session belongs to when it is saved (`store.rs:168`). */
export class Identity {
  ipAddress?: string;
  userAgent?: string;
  userId?: Json;

  constructor(ipAddress?: string, userAgent?: string, userId?: Json) {
    this.ipAddress = ipAddress;
    this.userAgent = userAgent;
    this.userId = userId;
  }
}

export const USER_AGENT_LENGTH = 500;
export const USER_ID_KEY = "_auth.web.id";

export interface SessionStore {
  read(id: string, lifetimeMs: number): Promise<string | undefined>;
  write(id: string, payload: string, lifetimeMs: number, identity: Identity, write: Write): Promise<void>;
  destroy(id: string): Promise<void>;
  destroyOthers?(userId: Json, except: string): Promise<void>;
  collectGarbage?(lifetimeMs: number): Promise<void>;
}

export function isExpired(writtenMs: number, lifetimeMs: number, now = systemNow()): boolean {
  return now - writtenMs > lifetimeMs;
}

interface MemoryRow {
  payload: string;
  written: number;
  userId?: Json;
}

/** `MemoryStore` (`store.rs:321`): one map, shared by clones, gone when the process exits. */
export class MemoryStore implements SessionStore {
  readonly rows = new Map<string, MemoryRow>();

  async read(id: string, lifetimeMs: number): Promise<string | undefined> {
    const row = this.rows.get(id);
    if (row === undefined || isExpired(row.written, lifetimeMs)) return undefined;
    return row.payload;
  }

  async write(id: string, payload: string, _lifetimeMs: number, identity: Identity, write: Write): Promise<void> {
    if (write === "existing" && !this.rows.has(id)) return;
    this.rows.set(id, { payload, written: systemNow(), userId: identity.userId });
  }

  async destroy(id: string): Promise<void> {
    this.rows.delete(id);
  }

  async destroyOthers(userId: Json, except: string): Promise<void> {
    for (const [id, row] of this.rows) {
      if (id !== except && jsonSame(row.userId, userId)) this.rows.delete(id);
    }
  }

  async collectGarbage(lifetimeMs: number): Promise<void> {
    for (const [id, row] of this.rows) {
      if (isExpired(row.written, lifetimeMs)) this.rows.delete(id);
    }
  }
}

function jsonSame(left: Json | undefined, right: Json): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right);
}

let fileWrites = 0;

/** `FileStore` (`store.rs:214`): one file per id. A temp file is renamed into place. */
export class FileStore implements SessionStore {
  readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  async read(id: string, lifetimeMs: number): Promise<string | undefined> {
    const file = this.#path(id);
    let info: { mtimeMs: number };
    try {
      info = await stat(file);
    } catch {
      return undefined;
    }
    if (isExpired(info.mtimeMs, lifetimeMs)) return undefined;
    try {
      return await readFile(file, "utf8");
    } catch {
      return undefined;
    }
  }

  async write(id: string, payload: string, _lifetimeMs: number, _identity: Identity, write: Write): Promise<void> {
    const file = this.#path(id);
    if (write === "existing") {
      try {
        await stat(file);
      } catch {
        return;
      }
    }
    await mkdir(this.directory, { recursive: true });
    const writeId = fileWrites++;
    const temporary = path.join(this.directory, `.${id}.${process.pid}.${writeId}.tmp`);
    try {
      await writeFile(temporary, payload);
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async destroy(id: string): Promise<void> {
    await rm(this.#path(id), { force: true });
  }

  /**
   * `collect_garbage` (`store.rs:285`). Dotfiles stay, except `*.tmp` leftovers. Expired session
   * files are removed.
   */
  async collectGarbage(lifetimeMs: number): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch {
      return;
    }
    for (const name of names) {
      if (name.startsWith(".") && !name.endsWith(".tmp")) continue;
      const file = path.join(this.directory, name);
      try {
        const info = await stat(file);
        if (isExpired(info.mtimeMs, lifetimeMs)) await rm(file, { force: true });
      } catch {
        // A file that vanished between the listing and the stat is already gone.
      }
    }
  }

  #path(id: string): string {
    return path.join(this.directory, id);
  }
}

/** Test stand-in for `Lottery::always_win` / `always_lose` (`lottery.rs:47`). */
let forcedLottery: boolean | undefined;

export function forceLottery(win: boolean | undefined): void {
  forcedLottery = win;
}

/** Odds of `wins` in `outOf` (`lottery.rs:29`). Zero never wins; `wins >= outOf` always wins. */
export function drawLottery(lottery: { wins: number; outOf: number }): boolean {
  if (forcedLottery !== undefined) return forcedLottery;
  if (!(lottery.outOf > 0) || lottery.wins <= 0) return false;
  if (lottery.wins >= lottery.outOf) return true;
  const bytes = randomBytes(4);
  const draw = bytes.readUInt32LE(0);
  return draw % lottery.outOf < lottery.wins;
}
