import type { Client } from "./client.ts";
import { PendingRequest, type PendingState } from "./pending.ts";
import { prepareBody, headersToRecord, snapshotRequest } from "./body.ts";
import { Request } from "./request.ts";
import { Response } from "./response.ts";
import { resolveUrl } from "./url.ts";
import { ClientHttpError, InvalidRequest } from "./error.ts";
import { dispatchFetch, transportFor, freshTransportKey } from "./transport.ts";
import { fakesFor } from "./fakes-registry.ts";
import type { Answer } from "./fake.ts";
import { retryAfterMs, type RetryConfig, type RetryWhen } from "./retry.ts";
import type { StreamedResponse } from "./stream.ts";
import { StreamedResponse as Streamed } from "./stream.ts";

export interface SendOptions {
  streaming: boolean;
}

function mergeInvalid(state: PendingState): InvalidRequest | undefined {
  if (state.invalid) return state.invalid;
  if (state.clientInvalid) return state.clientInvalid;
  return undefined;
}

export async function sendPending(
  client: Client,
  state: PendingState,
  basePath: string,
  options: SendOptions,
): Promise<Response | StreamedResponse> {
  let pending = applyBeforeSending(client, state);
  const invalid = mergeInvalid(pending);
  if (invalid) {
    throw ClientHttpError.invalid(new InvalidRequest(`the HTTP request is invalid: ${invalid.message}`, "request", invalid));
  }

  const url = resolveUrl(pending.baseUrl, pending.url, pending.query, pending.urlParameters);
  const headers = new Map(pending.headers);
  const body = await prepareBody(pending.method, pending.payload, pending.attachments, headers, basePath);

  const timeout = pending.timeoutMs ?? client.timeoutMs;
  const prepared = {
    method: pending.method,
    url,
    headers,
    body,
    timeout,
    totalTimeoutMs: pending.totalTimeoutMs,
    ensureSuccessful: pending.ensureSuccessful,
    retry: pending.retry,
    retryWhen: pending.retryWhen,
    transportKey: pending.transportKey,
    transportBuilders: [...client.transportBuilders, ...pending.transportBuilders],
    streaming: options.streaming,
  };

  const fakes = fakesFor(client.app);
  const active = fakes.active();
  let deadline = prepared.totalTimeoutMs > 0 ? Date.now() + prepared.totalTimeoutMs : undefined;
  let attempt = 1;

  for (;;) {
    const attemptTimeout = attemptLimit(prepared.timeout, deadline);
    const [outcome, faked] = await oneAttempt(client, prepared, active ?? undefined, attempt, attemptTimeout);
    const error = isClientHttpError(outcome) ? outcome : undefined;
    if (!error) {
      const value = outcome as Response | StreamedResponse;
      if (prepared.ensureSuccessful && !value.successful()) {
        if (options.streaming && value instanceof Streamed) {
          const full = await value.intoResponse();
          throw ClientHttpError.status(full);
        }
        throw ClientHttpError.status(value as Response);
      }
      return value;
    }

    const wait = retryWait(error, attempt, prepared.retry, prepared.retryWhen, deadline, prepared.timeout);
    if (wait === undefined) throw error;
    if (faked) {
      deadline = deadline === undefined ? undefined : deadline - wait;
    } else {
      await sleep(wait);
    }
    attempt += 1;
  }
}

function applyBeforeSending(client: Client, state: PendingState): PendingState {
  let pending = new PendingRequest(state);
  for (const hook of client.beforeSendingHooks) pending = hook(pending);
  return pending.state;
}

function attemptLimit(timeoutMs: number, deadline: number | undefined): number {
  if (deadline === undefined) return timeoutMs;
  const left = Math.max(1, deadline - Date.now());
  if (timeoutMs === 0) return left;
  return Math.min(timeoutMs, left);
}

function retryWait(
  error: ClientHttpError,
  attempt: number,
  retry: RetryConfig | undefined,
  retryWhen: RetryWhen | undefined,
  deadline: number | undefined,
  timeoutMs: number,
): number | undefined {
  if (!retry) return undefined;
  const retryable =
  (error.inner.tag === "connection" || error.inner.tag === "status")
    && attempt < retry.times
    && (retryWhen === undefined || retryWhen(error, attempt));
  if (!retryable) return undefined;

  let backoff = retry.backoff.delay(attempt);
  const response = error.response();
  const asked = response ? retryAfterMs(response, Date.now()) : undefined;
  if (asked !== undefined) backoff = Math.max(backoff, asked);

  // `retry.rs` / `sending.rs:80`: refuse to wait longer than the request timeout when set.
  if (asked !== undefined && timeoutMs > 0 && asked > timeoutMs) return undefined;
  if (asked !== undefined && timeoutMs === 0 && asked > backoff) return undefined;

  const fitsDeadline = deadline === undefined
    ? true
    : Date.now() + backoff < deadline;
  return fitsDeadline ? backoff : undefined;
}

async function oneAttempt(
  client: Client,
  prepared: {
    method: string;
    url: string;
    headers: Map<string, string>;
    body: Awaited<ReturnType<typeof prepareBody>>;
    timeout: number;
    ensureSuccessful: boolean;
    transportKey: object;
    transportBuilders: ((b: import("./transport.ts").TransportBuilder) => import("./transport.ts").TransportBuilder)[];
    streaming: boolean;
  },
  recording: import("./fake.ts").Recording | undefined,
  attempt: number,
  timeoutMs: number,
): Promise<[Response | StreamedResponse | ClientHttpError, boolean]> {
  const head = new Request(prepared.method, prepared.url, prepared.headers, { tag: "bytes", body: new Uint8Array() });
  const sent = await snapshotRequest(head, prepared.body);
  let answer: Answer | undefined;
  let faked = false;
  if (recording) {
    answer = recording.answer(sent);
    if (answer.tag === "stray") {
      recording.record(sent, undefined);
      return [answer.error, true];
    }
    if (answer.tag === "faked") {
      faked = true;
      const outcome = answer.outcome;
      if (outcome instanceof ClientHttpError) {
        recording.record(sent, undefined);
        return [outcome, true];
      }
      const response = outcome;
      runAfterResponse(client, response);
      recording.record(sent, response);
      if (prepared.streaming) {
        return [Streamed.fromBuffered(response), true];
      }
      if (prepared.ensureSuccessful && !response.successful()) {
        return [ClientHttpError.status(response), true];
      }
      return [response, true];
    }
  }

  let transport;
  try {
    transport = transportFor(prepared.transportKey, prepared.transportBuilders);
  } catch (error) {
    const invalid = error instanceof InvalidRequest ? error : new InvalidRequest("the HTTP client couldn't be created", "request", error);
    return [ClientHttpError.invalid(invalid), faked];
  }

  const init: RequestInit = {
    method: prepared.method,
    headers: headersToRecord(prepared.headers),
    body: prepared.body.initBody,
  };

  try {
    const network = await dispatchFetch(prepared.url, init, transport, timeoutMs);
    const response = new Response(network.status, network.headers, network.body, network.url);
    runAfterResponse(client, response);
    if (recording) recording.record(sent, response);
    if (prepared.streaming) {
      return [Streamed.fromBuffered(response), faked];
    }
    if (prepared.ensureSuccessful && !response.successful()) {
      return [ClientHttpError.status(response), faked];
    }
    return [response, faked];
  } catch (error) {
    if (error instanceof ClientHttpError) {
      if (recording) recording.record(sent, undefined);
      return [error, faked];
    }
    throw error;
  }
}

function runAfterResponse(client: Client, response: Response): void {
  for (const hook of client.afterResponseHooks) hook(response);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isClientHttpError(value: unknown): value is ClientHttpError {
  return value instanceof ClientHttpError
    || (typeof value === "object" && value !== null && "inner" in value && "isTimeout" in value);
}

export function defaultTransportKey(): object {
  return freshTransportKey();
}