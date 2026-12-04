import { handleWorkerRequest } from "@laravel-ts/framework/foundation";
import { configure } from "./app.ts";

/** The Hyperdrive binding fields the mysql2 Workers example reads. */
interface HyperdriveBinding {
  connectionString?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
}

interface WorkerEnv {
  HYPERDRIVE: HyperdriveBinding;
  APP_ENV?: string;
  APP_DEBUG?: string;
  APP_KEY?: string;
  APP_URL?: string;
  HOST?: string;
  PORT?: string;
  LOG_LEVEL?: string;
  LOG_FORMAT?: string;
  LOG_CHANNEL?: string;
}

interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

// The connection is opened for this request and closed before `fetch` resolves,
// so `ctx.waitUntil` is not needed to keep it alive.
export default {
  async fetch(request: Request, env: WorkerEnv, ctx: WorkerContext): Promise<Response> {
    void ctx;
    return handleWorkerRequest(() => configure(), request, env);
  },
};
