/**
 * `queue.rs` `QueueManager` (`queue.rs:318`). Connections are created on first use. In the testing
 * environment every job reaches the default connection (`queue.rs:426`), which is sync unless the
 * test sets `QUEUE_CONNECTION`.
 */

import type { Services } from "../foundation/container.ts";
import { Context } from "../foundation/context.ts";
import {
  connectionQueue,
  driverName,
  type ConnectionConfig,
  type QueueConfig,
} from "./config.ts";
import { DatabaseQueueDriver, FailedJobsStore } from "./database.ts";
import {
  ConnectionDefinition,
  bulkDefault,
  emptySizes,
  type DriverFactory,
  type QueueDriver,
  type QueueSizes,
} from "./driver.ts";
import type { Fakes } from "./fake.ts";
import { encodePayload, runOnce, type Payload } from "./payload.ts";

export class QueueManager {
  readonly config: QueueConfig;
  readonly services: Services;
  /** `queue.rs:326`: testing sends every job to the default connection. */
  readonly testing: boolean;
  readonly fakes: Fakes;
  readonly #factories = new Map<string, DriverFactory>();
  readonly #created = new Map<string, Promise<QueueDriver>>();

  constructor(config: QueueConfig, services: Services, testing: boolean, fakes: Fakes) {
    this.config = config;
    this.services = services;
    this.testing = testing;
    this.fakes = fakes;
  }

  defaultConnection(): string {
    return this.config.default;
  }

  connectionNames(): string[] {
    return Object.keys(this.config.connections).sort();
  }

  connection(name: string): ConnectionConfig {
    const config = this.config.connections[name];
    if (config === undefined) throw new Error(`queue connection \`${name}\` isn't defined`);
    return config;
  }

  /** `queue.rs:378` `route`. */
  route(connection: string | undefined, queue: string | undefined): { connection: string; queue: string } {
    const name = connection ?? this.config.default;
    const config = this.connection(name);
    return { connection: name, queue: queue ?? connectionQueue(config) };
  }

  /** `queue.rs:385`. The sync connection runs a job as soon as it is pushed. */
  runsInline(connection: string): boolean {
    return this.connection(this.target(connection)).driver === "sync";
  }

  /** `queue.rs:426`. The named connection must exist even when testing redirects it. */
  target(connection: string): string {
    this.connection(connection);
    return this.testing ? this.config.default : connection;
  }

  messagingSystem(connection: string): string | undefined {
    try {
      const config = this.connection(connection);
      if (config.driver === "sqs" || config.driver === "cloud") return "aws_sqs";
      return driverName(config);
    } catch {
      return undefined;
    }
  }

  extend(name: string, factory: DriverFactory): void {
    this.#factories.set(name.toLowerCase(), factory);
  }

  async push(connection: string, queue: string, payload: Payload, delayMs: number): Promise<void> {
    const target = this.target(connection);
    const config = this.connection(target);
    if (config.driver === "discard") return;
    if (config.driver === "sync") {
      await runOnce(payload, target, queue);
      return;
    }
    await (await this.driver(target)).push(queue, encodePayload(payload), delayMs);
  }

  async bulk(connection: string, queue: string, payloads: Payload[]): Promise<void> {
    const target = this.target(connection);
    if (this.connection(target).driver === "discard") return;
    const encoded = payloads.map(encodePayload);
    const driver = await this.driver(target);
    if (driver.bulk) await driver.bulk(queue, encoded);
    else await bulkDefault(driver, queue, encoded);
  }

  /** `queue.rs:476`. Sync and discard keep nothing, so their counts are zero. */
  async sizes(connection: string, queue: string): Promise<QueueSizes | undefined> {
    const config = this.connection(connection);
    if (config.driver === "sync" || config.driver === "discard") return emptySizes();
    const driver = await this.driver(connection);
    if (!driver.sizes) return undefined;
    return driver.sizes(queue);
  }

  async driver(name: string): Promise<QueueDriver> {
    const config = this.connection(name);
    if (config.driver === "sync" || config.driver === "discard") {
      throw new Error(
        `queue connection \`${name}\` uses the \`${config.driver}\` driver, which keeps no jobs to work`,
      );
    }
    const existing = this.#created.get(name);
    if (existing) return existing;
    const creating = this.#open(name, config);
    this.#created.set(name, creating);
    try {
      return await creating;
    } catch (error) {
      this.#created.delete(name);
      throw error;
    }
  }

  failed(): FailedJobsStore | undefined {
    if (this.config.failed.driver === "discard") return undefined;
    return new FailedJobsStore(this.config.failed.table);
  }

  async #open(name: string, config: ConnectionConfig): Promise<QueueDriver> {
    const factory = this.#factories.get(driverName(config).toLowerCase());
    if (factory) return factory(this.services, new ConnectionDefinition(name, config));
    return builtIn(name, config);
  }
}

async function builtIn(name: string, config: ConnectionConfig): Promise<QueueDriver> {
  if (config.driver === "database") return new DatabaseQueueDriver(config);
  if (config.driver === "redis") throw new Error("the `redis` queue driver needs the `redis` feature");
  if (config.driver === "sqs" || config.driver === "cloud") {
    throw new Error(`the \`${config.driver}\` queue driver needs the \`sqs\` feature`);
  }
  throw new Error(`queue connection \`${name}\` uses the driver \`${driverName(config)}\`, which isn't registered`);
}

export function queueManager(): QueueManager {
  const found = Context.expect("laravel::queue::manager()").services().built(QueueManager);
  if (found === undefined) {
    throw new Error("`laravel::queue::manager()` needs `QueueManager` registered with the container");
  }
  return found;
}
