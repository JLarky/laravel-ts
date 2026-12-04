/**
 * Dot-notation session values (`session/mod.rs:436-472` and `http/input.rs` `get` / `forget`).
 * A numeric segment addresses a list. Forgetting a list item writes `null` so later indexes stay.
 */

export type Json = null | boolean | number | string | Json[] | JsonMap;
export interface JsonMap {
  [key: string]: Json;
}

export function cloneJson<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

/** `to_json` (`mod.rs:393`): values that aren't JSON are dropped. */
export function toJson(value: unknown): Json | undefined {
  const seen = new WeakSet<object>();
  try {
    const json = JSON.stringify(value, function (_key, current: unknown) {
      if (typeof current === "bigint" || typeof current === "function" || typeof current === "symbol") {
        throw new Error("unserializable");
      }
      if (typeof current === "object" && current !== null) {
        if (current instanceof Map || current instanceof Set || current instanceof Date) throw new Error("unserializable");
        if (seen.has(current)) throw new Error("circular");
        seen.add(current);
      }
      if (current === undefined) throw new Error("undefined");
      return current;
    });
    if (json === undefined) return undefined;
    return JSON.parse(json) as Json;
  } catch {
    return undefined;
  }
}

function isMap(value: Json | undefined): value is JsonMap {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function indexOf(segment: string): number | undefined {
  if (!/^(0|[1-9]\d*)$/.test(segment)) return undefined;
  const index = Number(segment);
  return Number.isSafeInteger(index) ? index : undefined;
}

/** `input.rs:577` `get`. */
export function getPath(root: JsonMap, path: string): Json | undefined {
  const segments = path.split(".");
  let value: Json | undefined = root[segments[0] ?? ""];
  if (!Object.hasOwn(root, segments[0] ?? "")) return undefined;
  for (const segment of segments.slice(1)) {
    if (Array.isArray(value)) {
      const index = indexOf(segment);
      if (index === undefined || index >= value.length) return undefined;
      value = value[index];
    } else if (isMap(value)) {
      if (!Object.hasOwn(value, segment)) return undefined;
      value = value[segment];
    } else {
      return undefined;
    }
  }
  return value;
}

/**
 * `child` (`mod.rs:451`): a list keeps its items when the segment is an index or the next index.
 * Any other value that isn't an object becomes an empty object.
 */
function child(holder: { value: Json }, segment: string): { value: Json } {
  const current = holder.value;
  if (Array.isArray(current)) {
    const index = indexOf(segment);
    if (index !== undefined && index <= current.length) {
      if (index === current.length) current.push(null);
      return {
        get value() {
          return current[index]!;
        },
        set value(next: Json) {
          current[index] = next;
        },
      };
    }
  }
  if (isMap(current)) {
    if (!Object.hasOwn(current, segment)) current[segment] = null;
    return {
      get value() {
        return current[segment]!;
      },
      set value(next: Json) {
        current[segment] = next;
      },
    };
  }
  const created: JsonMap = {};
  holder.value = created;
  created[segment] = null;
  return {
    get value() {
      return created[segment]!;
    },
    set value(next: Json) {
      created[segment] = next;
    },
  };
}

/** `insert` (`mod.rs:436`). */
export function insertPath(root: JsonMap, path: string, value: Json): void {
  const segments = path.split(".");
  const first = segments[0] ?? "";
  if (segments.length === 1) {
    root[first] = value;
    return;
  }
  if (!Object.hasOwn(root, first)) root[first] = null;
  let slot = {
    get value(): Json {
      return root[first]!;
    },
    set value(next: Json) {
      root[first] = next;
    },
  };
  for (const segment of segments.slice(1, -1)) slot = child(slot, segment);
  const last = segments[segments.length - 1] ?? "";
  const leaf = child(slot, last);
  leaf.value = value;
}

/** `input.rs:640` `forget_segments`. A list item becomes null. */
export function forgetPath(root: JsonMap, path: string): void {
  const segments = path.split(".");
  const last = segments[segments.length - 1] ?? "";
  if (segments.length === 1) {
    delete root[last];
    return;
  }
  const parent = getPath(root, segments.slice(0, -1).join("."));
  if (Array.isArray(parent)) {
    const index = indexOf(last);
    if (index !== undefined && index < parent.length) parent[index] = null;
  } else if (isMap(parent)) {
    delete parent[last];
  }
}
