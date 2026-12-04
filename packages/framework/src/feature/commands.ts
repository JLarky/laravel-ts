/**
 * `feature:purge` (`laravel-rust-0.1.4/src/feature/provider.rs`). Loaded with a non-literal
 * `import()` from `Application.runCli`, so the Worker bundle does not include it.
 */

import type { Application } from "../foundation/index.ts";
import { similar } from "./any.ts";
import { currentRegistration } from "./check.ts";
import { Store } from "./store.ts";

export interface FeatureConsole {
  info(message: string): void;
  success(message: string): void;
  warn(message: string): void;
}

export function featureConsoleSink(): FeatureConsole & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (message) => lines.push(message),
    success: (message) => lines.push(message),
    warn: (message) => lines.push(message),
  };
}

export interface PurgeOptions {
  features?: string[];
  except?: string[];
  exceptDefined?: boolean;
}

export async function purge(options: PurgeOptions = {}, sink: FeatureConsole = featureConsoleSink()): Promise<void> {
  const store = await ContextStore();
  let stored = await store.storedNames();
  stored.sort();
  stored = [...new Set(stored)];

  const requested = [...new Set(options.features ?? [])].sort();
  let features: string[];
  if (requested.length === 0) {
    features = stored;
  } else {
    const known: string[] = [];
    for (const feature of requested) {
      if (stored.includes(feature) || currentRegistration(feature) !== undefined) {
        known.push(feature);
      } else {
        const close = similar(feature);
        if (close !== undefined) sink.warn(`Feature \`${feature}\` isn't defined or stored. Did you mean \`${close}\`?`);
        else sink.warn(`Feature \`${feature}\` isn't defined or stored.`);
      }
    }
    features = known;
  }

  const except = new Set(options.except ?? []);
  features = features.filter(
    (feature) => !except.has(feature) && !(options.exceptDefined === true && currentRegistration(feature) !== undefined),
  );
  if (features.length === 0) {
    sink.info("No features to purge.");
    return;
  }

  await store.purge(features);
  const config = (await import("../foundation/context.ts")).Context.expect("feature:purge").config();
  if (config.features?.store.kind === "memory") {
    sink.warn("Feature store `memory` only reaches this process, so other processes keep their values.");
  }
  if (features.length === 1) sink.success(`Feature \`${features[0]}\` purged.`);
  else sink.success(`${features.length} features purged.`);
}

async function ContextStore(): Promise<Store> {
  const { Context } = await import("../foundation/context.ts");
  return Context.expect("feature:purge").services().resolve(Store);
}

export async function runFeatureCommand(app: Application, args: string[], sink?: FeatureConsole): Promise<void> {
  const console = sink ?? featureConsoleSink();
  const [command, ...rest] = args;
  if (command !== "feature:purge") throw new Error("Usage: feature:purge [FEATURES] [--except=FEATURE] [--except-defined]");
  const features: string[] = [];
  const except: string[] = [];
  let exceptDefined = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (arg === "--except-defined") {
      exceptDefined = true;
      continue;
    }
    if (arg === "--except") {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error("--except needs a feature name");
      except.push(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--except=")) {
      except.push(arg.slice("--except=".length));
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`unknown option \`${arg}\``);
    features.push(arg);
  }
  void app;
  await purge({ features, except, exceptDefined }, console);
}
