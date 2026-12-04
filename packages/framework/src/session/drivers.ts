/**
 * `Drivers` (`laravel-rust-http-0.1.4/src/session/drivers.rs`) and the backend `StartSession` resolves.
 *
 * The selected driver's factory runs the first time a request uses the session. Redis is refused
 * here: `session/redis.rs` is not ported. `array` is not an alias of `memory` (`drivers.rs:112`).
 */

import path from "node:path";
import { Database } from "../db/connection.ts";
import { configFromEnv, detectDriver } from "../db/index.ts";
import type { AppConfig } from "../foundation/config.ts";
import { Services } from "../foundation/container.ts";
import { assertSessionTable, DatabaseStore } from "./database.ts";
import { sessionOf, type SessionConfig } from "./config.ts";
import { FileStore, MemoryStore, type SessionStore } from "./store.ts";

export class SessionBackend {
  /** `undefined` is the cookie driver, which keeps the payload in the cookie itself. */
  readonly store: SessionStore | undefined;

  constructor(store: SessionStore | undefined) {
    this.store = store;
  }

  static cookie(): SessionBackend {
    return new SessionBackend(undefined);
  }
}

export type SessionFactory = (config: AppConfig, session: SessionConfig) => Promise<SessionBackend>;

export class Drivers {
  readonly factories = new Map<string, SessionFactory>();

  constructor() {
    this.extend("file", async (_config, session) => new SessionBackend(new FileStore(path.resolve(session.files))));
    this.extend("memory", async () => new SessionBackend(new MemoryStore()));
    this.extend("database", async (config, session) => {
      const database = new Database();
      database.configure({ ...configFromEnv(config.database), driver: detectDriver(config.database) });
      openPools.add(database);
      return new SessionBackend(new DatabaseStore(database, session.table));
    });
    this.extend("cookie", async () => SessionBackend.cookie());
  }

  /** `Drivers::extend` (`drivers.rs:49`). A later registration replaces an earlier one. */
  extend(name: string, factory: SessionFactory): this {
    this.factories.set(name.toLowerCase(), factory);
    return this;
  }

  /**
   * Register the configured driver (`drivers.rs:71`). An unknown name, `redis`, or `array` stops
   * startup. An invalid database table name does too (`database.rs:38`).
   */
  register(services: Services, config: AppConfig): void {
    const session = sessionOf(config);
    const name = String(session.driver).toLowerCase();
    if (name === "database") assertSessionTable(session.table);
    const factory = this.factories.get(name);
    if (factory === undefined) {
      if (name === "redis") throw new Error("the `redis` session driver isn't ported");
      if (name === "array") {
        throw new Error("the session driver `array` isn't registered: the in-memory driver is `memory`");
      }
      throw new Error(`the session driver \`${name}\` isn't registered`);
    }
    services.singleton(SessionBackend, () => factory(config, session));
  }
}

const openPools = new Set<Database>();

/** Close session pools opened for this process. Tests call this so Node can exit. */
export async function closeSessionPools(): Promise<void> {
  const pools = [...openPools];
  openPools.clear();
  await Promise.all(pools.map((pool) => pool.close()));
}

export function registerSessions(services: Services, config: AppConfig): void {
  const existing = services.built(Drivers);
  const drivers = existing ?? new Drivers();
  if (existing === undefined) services.instance(Drivers, drivers);
  drivers.register(services, config);
}
