/**
 * `queue/events.rs`. The sync connection and `dispatchSync` do not dispatch these (`events.rs:4`).
 * Listeners run in the job's context, so they see the values the job was dispatched with and the
 * values it added while it ran.
 */

import { dispatch as dispatchEvent } from "../events/dispatch.ts";
import { Context } from "../foundation/context.ts";

export interface JobInfo {
  id: string;
  name: string;
  connection: string;
  queue: string;
  attempt: number;
}

/** `events.rs:71` `JobOutcome`. */
export type JobOutcome =
  | "succeeded"
  | "released"
  | "deleted"
  | "debounced"
  | "missing models"
  | "retrying"
  | "failed";

/** `events.rs:46`. `durationMs` is `ExactDuration` in milliseconds. */
export class JobProcessed {
  readonly job: JobInfo;
  readonly outcome: JobOutcome;
  readonly durationMs: number;

  constructor(job: JobInfo, outcome: JobOutcome, durationMs: number) {
    this.job = job;
    this.outcome = outcome;
    this.durationMs = durationMs;
  }
}

/** `events.rs:57`. Dispatched after the job's `failed` hook. */
export class JobFailed {
  readonly job: JobInfo;
  readonly error: Error;

  constructor(job: JobInfo, error: Error) {
    this.job = job;
    this.error = error;
  }
}

/** `worker.rs:535`. A listener error is reported and does not change the job's outcome. */
export async function emitJobEvent(event: JobProcessed | JobFailed): Promise<void> {
  try {
    const key = event instanceof JobProcessed ? JobProcessed : JobFailed;
    await dispatchEvent(event, key);
  } catch (error) {
    report(error);
  }
}

const reported: Error[] = [];

/** Errors a job reported. Tests read this; the application logger is the console. */
export function reportedErrors(): readonly Error[] {
  return reported;
}

export function clearReported(): void {
  reported.length = 0;
}

export function report(error: unknown): void {
  const asError = error instanceof Error ? error : new Error(String(error));
  reported.push(asError);
  const context = Context.current();
  if (context !== undefined) context.local(ReportList).errors.push(asError);
}

export class ReportList {
  readonly errors: Error[] = [];
}
