/**
 * Ports the hot path of `laravel-rust-database-0.1.4/src/db/pools.rs`: a configured pool parks a
 * connection that a query finished cleanly, so the next query takes it back instead of checking
 * in and out of the driver (`Parking`, `lease`, `Lease`'s `Drop`).
 *
 * One host, the writer. `preferred` (`pools.rs:392`) is an atomic load of index 0. There is no
 * reader group on this slice, so `acquire_read` (`connection.rs:259`) never calls `uses_writer`
 * and always leases the writer. A connection parked for `PARK_IDLE` goes back to the driver,
 * which is also where a connection older than `LEASE_MAX` goes (`pools.rs:67-73`, `208-224`).
 */

import type { Executor, HeldConnection } from "./driver.ts";

/** `pools.rs::PARK_IDLE`: a parked connection returns to the driver after this long idle. */
const PARK_IDLE_MS = 1000;
/** `pools.rs::LEASE_MAX`: a connection goes back to the driver a minute after it was first checked out. */
const LEASE_MAX_MS = 60_000;
/** `ConnectionConfig::acquire_timeout` default (`config/database.rs:304`): 30 seconds. */
const ACQUIRE_TIMEOUT_MS = 30_000;

interface Parked {
  connection: HeldConnection;
  parkedAt: number;
  leasedAt: number;
}

/** A connection one query holds. `finish` is `Lease`'s `Drop`. */
export interface ConnectionLease {
  readonly connection: Executor;
  finish(clean: boolean): void;
}

/**
 * `pools.rs::Parking` plus the `lease` future (`pools.rs:489`): a semaphore of `maxConnections`
 * permits, and the connections queries finished with.
 */
export class Parking {
  /** `Group::preferred`, always 0 with one host (`pools.rs:364`, `392`). */
  readonly preferred = 0;
  readonly #permits: Semaphore;
  readonly #parked: Parked[] = [];
  readonly #checkout: () => Promise<HeldConnection>;
  #closed = false;
  #sweep: ReturnType<typeof setInterval>;

  constructor(maxConnections: number, checkout: () => Promise<HeldConnection>) {
    this.#permits = new Semaphore(maxConnections);
    this.#checkout = checkout;
    this.#sweep = setInterval(() => this.#sweepIdle(), PARK_IDLE_MS);
    unrefTimer(this.#sweep);
  }

  /** Check out a connection by the acquire deadline: a parked one, or one from the driver. */
  async lease(): Promise<ConnectionLease> {
    if (this.#closed) throw new Error("couldn't acquire a connection: pool closed");
    // Writer acquire passes no routing state, so the host is `preferred.load` (`pools.rs:393`).
    const host = this.preferred;
    if (host !== 0) throw new Error("couldn't acquire a connection");

    const deadline = performance.now() + ACQUIRE_TIMEOUT_MS;
    await this.#permits.acquire(deadline);
    if (this.#closed) {
      this.#permits.release();
      throw new Error("couldn't acquire a connection: pool closed");
    }

    const parked = this.#parked.pop();
    if (parked) return this.#held(parked.connection, parked.leasedAt);

    try {
      const connection = await withDeadline(deadline, this.#checkout(), (late) => late.release());
      return this.#held(connection, performance.now());
    } catch (error) {
      this.#permits.release();
      throw error;
    }
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#sweep);
    this.#permits.close();
    const parked = this.#parked.splice(0);
    for (const entry of parked) entry.connection.release();
  }

  #held(connection: HeldConnection, leasedAt: number): ConnectionLease {
    let finished = false;
    return {
      connection,
      finish: (clean) => {
        if (finished) return;
        finished = true;
        // Park before the permit drops, so the query that gets the permit finds the connection.
        if (clean && !this.#closed && performance.now() - leasedAt < LEASE_MAX_MS) {
          this.#parked.push({ connection, parkedAt: performance.now(), leasedAt });
        } else {
          connection.release();
        }
        this.#permits.release();
      },
    };
  }

  /** `Parking::sweep`: return connections parked longer than `PARK_IDLE` to the driver. */
  #sweepIdle(): void {
    if (this.#closed) return;
    const now = performance.now();
    const keep: Parked[] = [];
    for (const parked of this.#parked.splice(0)) {
      if (now - parked.parkedAt >= PARK_IDLE_MS) parked.connection.release();
      else keep.push(parked);
    }
    this.#parked.push(...keep);
  }
}

/**
 * `query.rs::finished` for MySQL: a statement that ran to a server error still leaves the
 * connection reusable. A dropped connection (`4031`, I/O reset, server gone) does not.
 */
export function statementFinished(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string; errno?: number };
  if (err.errno === 4031 || err.errno === 2006 || err.errno === 2013) return false;
  if (
    err.code === "PROTOCOL_CONNECTION_LOST"
    || err.code === "ECONNRESET"
    || err.code === "EPIPE"
    || err.code === "ECONNREFUSED"
    || err.code === "ECONNABORTED"
  ) {
    return false;
  }
  return true;
}

/** `Parking::permits`: one permit per connection the pool may hand out at once. */
class Semaphore {
  #available: number;
  readonly #waiters: Array<(error?: Error) => void> = [];
  #closed = false;

  constructor(max: number) {
    this.#available = max;
  }

  /**
   * Waits for a permit until `deadline`, like `timeout_at(deadline, semaphore.acquire())`: a free
   * permit is taken without arming a timer (tokio polls the inner future first), and a waiter that
   * times out leaves the queue, as dropping tokio's `Acquire` future does, so it never takes a
   * permit after its caller has given up.
   */
  acquire(deadline: number): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("couldn't acquire a connection: pool closed"));
    if (this.#available > 0) {
      this.#available -= 1;
      return Promise.resolve();
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) return Promise.reject(new Error("couldn't acquire a connection"));
    return new Promise((resolve, reject) => {
      const waiter = (error?: Error) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const timer = setTimeout(() => {
        const index = this.#waiters.indexOf(waiter);
        if (index !== -1) this.#waiters.splice(index, 1);
        reject(new Error("couldn't acquire a connection"));
      }, remaining);
      this.#waiters.push(waiter);
    });
  }

  release(): void {
    const waiter = this.#waiters.shift();
    if (waiter) waiter();
    else this.#available += 1;
  }

  close(): void {
    this.#closed = true;
    const error = new Error("couldn't acquire a connection: pool closed");
    for (const waiter of this.#waiters.splice(0)) waiter(error);
  }
}

/**
 * `tokio::time::timeout_at`: the work loses when the deadline passes. Dropping the future in Rust
 * drops whatever it would have produced; a JS promise keeps running, so a result that arrives after
 * the deadline goes to `abandon` (a late connection is released back to the driver, not leaked).
 */
function withDeadline<T>(deadline: number, work: Promise<T>, abandon: (late: T) => void): Promise<T> {
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    work.then(abandon, () => {});
    return Promise.reject(new Error("couldn't acquire a connection"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error("couldn't acquire a connection"));
    }, remaining);
    work.then(
      (value) => {
        if (settled) return abandon(value);
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function unrefTimer(timer: ReturnType<typeof setInterval>): void {
  if (typeof timer === "object" && timer && "unref" in timer) {
    (timer as { unref: () => void }).unref();
    return;
  }
  const deno = (globalThis as { Deno?: { unrefTimer?: (id: number) => void } }).Deno;
  if (typeof timer === "number") deno?.unrefTimer?.(timer);
}
