/**
 * `queue/driver.rs`: a backend that stores payloads unchanged and hands each one to one worker.
 *
 * `HEARTBEAT` is 15s and `LEASE` is 60s (`driver.rs:16-20`). A lapsed reservation is free for the
 * next worker, and that next reservation counts as another attempt.
 */

import type { Services } from "../foundation/container.ts";
import type { ConnectionConfig } from "./config.ts";

/** `driver.rs:16`. */
export const HEARTBEAT_MS = 15_000;
/** `driver.rs:20`. */
export const LEASE_MS = 60_000;

/** `driver.rs:250` `Reservation`. */
export type Reservation = "held" | "lost";

/** `driver.rs` `Failed`: the driver deleted the job, lost it, or kept the failure itself. */
export type FailedDisposition = "removed" | "lost" | "kept";

/** `driver.rs:163` `QueueSizes`. */
export interface QueueSizes {
  pending: number;
  delayed: number;
  reserved: number;
  /** When the oldest pending job was dispatched, as a timestamp string, or `undefined`. */
  oldestPending?: string;
  approximate: boolean;
}

export function totalSize(sizes: QueueSizes): number {
  return sizes.pending + sizes.delayed + sizes.reserved;
}

export function emptySizes(): QueueSizes {
  return { pending: 0, delayed: 0, reserved: 0, approximate: false };
}

/** `driver.rs:189` `ReservedJob`. */
export interface ReservedJob {
  queue(): string;
  payload(): string;
  attempts(): number;
  renew(): Promise<Reservation>;
  delete(): Promise<Reservation>;
  release(delayMs: number): Promise<Reservation>;
  /** Default deletes the job (`driver.rs:236`). Return `"kept"` when the backend stores the failure. */
  fail?(error: Error): Promise<FailedDisposition>;
}

/** `driver.rs:82` `Driver`. `delayMs` is the delay before the job is available. */
export interface QueueDriver {
  push(queue: string, payload: string, delayMs: number): Promise<void>;
  reserve(queues: readonly string[]): Promise<ReservedJob | undefined>;
  clear(queue: string): Promise<number>;
  bulk?(queue: string, payloads: readonly string[]): Promise<void>;
  sizes?(queue: string): Promise<QueueSizes | undefined>;
}

export async function bulkDefault(driver: QueueDriver, queue: string, payloads: readonly string[]): Promise<void> {
  for (const payload of payloads) await driver.push(queue, payload, 0);
}

export async function failDefault(job: ReservedJob): Promise<FailedDisposition> {
  return (await job.delete()) === "held" ? "removed" : "lost";
}

/** `driver.rs` `ConnectionDefinition`: the connection a factory builds a driver for. */
export class ConnectionDefinition {
  readonly name: string;
  readonly config: ConnectionConfig;

  constructor(name: string, config: ConnectionConfig) {
    this.name = name;
    this.config = config;
  }

  settings<T>(): T | undefined {
    return this.config.driver === "custom" ? (this.config.settings as T | undefined) : undefined;
  }
}

export type DriverFactory = (services: Services, definition: ConnectionDefinition) => Promise<QueueDriver> | QueueDriver;
