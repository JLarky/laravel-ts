/**
 * `laravel-rust-notifications-0.1.4/src/slack/interaction.rs` (`Encoded`, registry).
 */

export interface SlackAction<T> {
  readonly NAME: string;
  options(): { queue?: string; tries?: number };
  handle(self: T, interaction: import("./interaction.ts").Interaction): Promise<void> | void;
}

export class Encoded {
  readonly name: string;
  readonly json: string;
  readonly error?: string;

  constructor(name: string, json: string, error?: string) {
    this.name = name;
    this.json = json;
    this.error = error;
  }

  static fromAction<T>(name: string, action: T): Encoded {
    try {
      return new Encoded(name, JSON.stringify(action));
    } catch (error) {
      return new Encoded(name, "", error instanceof Error ? error.message : String(error));
    }
  }
}

/** FNV-1a hash for Slack's unique `action_id` per element (`interaction.rs:385`). */
export function actionId(name: string, kind: string, carried: string): string {
  let hash = 0x811c_9dc5;
  for (const byte of new TextEncoder().encode(kind)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x0100_0193);
  }
  hash ^= 0;
  hash = Math.imul(hash, 0x0100_0193);
  for (const byte of new TextEncoder().encode(carried)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x0100_0193);
  }
  return `${name}#${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export interface ActionRegistration {
  readonly name: string;
  decode(value: string): unknown;
  dispatch(value: string, interaction: import("./interaction.ts").Interaction): Promise<void>;
  options(): ReturnType<SlackAction<unknown>["options"]>;
}

const registry = new Map<string, ActionRegistration>();

export function registerAction<T>(
  ctor: new () => T,
  spec: {
    name: string;
    options?: () => ReturnType<SlackAction<T>["options"]>;
    handle: (instance: T, interaction: import("./interaction.ts").Interaction) => Promise<void> | void;
  },
): void {
  registry.set(spec.name, {
    name: spec.name,
    decode(value: string) {
      return JSON.parse(value) as T;
    },
    async dispatch(value, interaction) {
      const instance = new ctor();
      Object.assign(instance as object, JSON.parse(value) as object);
      await spec.handle(instance as T, interaction);
    },
    options: spec.options ?? (() => ({})),
  });
}

export function actionRegistry(): ReadonlyMap<string, ActionRegistration> {
  return registry;
}

export function slackAction<T>(spec: {
  name: string;
  options?: () => ReturnType<SlackAction<T>["options"]>;
  handle: (instance: T, interaction: import("./interaction.ts").Interaction) => Promise<void> | void;
}) {
  return <C extends new () => T>(ctor: C): C => {
    registerAction(ctor, spec);
    return ctor;
  };
}