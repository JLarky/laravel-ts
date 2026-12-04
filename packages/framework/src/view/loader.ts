/**
 * Dot names become `resources/views/<a>/<b>.html`. `laravel::` is the framework namespace:
 * `resources/views/vendor/laravel/...` wins over the shipped template.
 *
 * `node:fs` is required only when a file is opened, and Workers never open one. Embedded
 * `laravel::` views still render there. An application view on Workers fails with a clear error.
 */

import { createRequire } from "node:module";
import { onWorkers } from "../runtime/host.ts";
import type { ViewLoader } from "./engine.ts";
import { FRAMEWORK_VIEWS } from "./templates.ts";

const WORKERS_FILE =
  "view files aren't available on Cloudflare Workers (there is no filesystem). `laravel::` mail views still render; pass an HTML or text body, or render the view outside Workers.";

export function viewLoader(basePath: string): ViewLoader {
  return {
    load(name: string): string | undefined {
      if (name.startsWith("laravel::")) {
        const relative = name.slice("laravel::".length).replaceAll(".", "/");
        const override = readIfPresent(`${trim(basePath)}/resources/views/vendor/laravel/${relative}.html`);
        if (override !== undefined) return override;
        return FRAMEWORK_VIEWS[name];
      }
      if (onWorkers()) throw workersViewError(name);
      const relative = name.replaceAll(".", "/");
      return readIfPresent(`${trim(basePath)}/resources/views/${relative}.html`);
    },
  };
}

/** Thrown when an application view is rendered on Workers. */
export function workersViewError(name: string): Error {
  return new Error(`the view \`${name}\` can't be read: ${WORKERS_FILE}`);
}

export function assertViewFilesAvailable(name: string): void {
  if (onWorkers() && !name.startsWith("laravel::")) throw workersViewError(name);
}

function trim(path: string): string {
  return path.replace(/\/+$/, "") || ".";
}

function readIfPresent(file: string): string | undefined {
  if (onWorkers()) return undefined;
  try {
    return readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function readFile(file: string): string {
  const require = createRequire(import.meta.url);
  const fs = require("node:fs") as { readFileSync(path: string, encoding: "utf8"): string };
  return fs.readFileSync(file, "utf8");
}
