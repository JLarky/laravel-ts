/** Serialize query/form values like `pending.rs:text_pairs`. */
export function textPairs(value: unknown): { ok: true; pairs: [string, string][] } | { ok: false; error: string } {
  let normalized: unknown;
  if (Array.isArray(value)) {
    const pairs: [string, string][] = [];
    for (const item of value) {
      if (!Array.isArray(item) || item.length !== 2) {
        return { ok: false, error: "expected pairs, such as `[('page', 2)]`" };
      }
      const key = scalarValue(item[0]);
      if (key === undefined) return { ok: false, error: "every key must be text or a number" };
      if (item[1] === null || item[1] === undefined) continue;
      const val = scalarValue(item[1]);
      if (val === undefined) {
        return { ok: false, error: `\`${key}\` holds a list or an object, which can't be encoded` };
      }
      pairs.push([key, val]);
    }
    return { ok: true, pairs };
  } else if (value instanceof Map) {
    normalized = Object.fromEntries([...value.entries()].sort(([a], [b]) => String(a).localeCompare(String(b))));
  } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    // Preserve struct field order; sort plain maps like Rust's `BTreeMap` only when tagged.
    normalized = value;
  } else {
    return { ok: false, error: "expected pairs, a struct or a map" };
  }

  const out: [string, string][] = [];
  for (const [key, raw] of Object.entries(normalized as Record<string, unknown>)) {
    if (raw === null || raw === undefined) continue;
    const scalar = scalarValue(raw);
    if (scalar === undefined) {
      return { ok: false, error: `\`${key}\` holds a list or an object, which can't be encoded` };
    }
    out.push([key, scalar]);
  }
  return { ok: true, pairs: out };
}

function scalarValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

/** `body.rs:184` */
export function encodeForm(fields: readonly (readonly [string, string])[]): string {
  return fields.map(([name, val]) => `${encodeQueryComponent(name)}=${encodeQueryComponent(val)}`).join("&");
}

/** Query and form encoding uses `+` for spaces, like Rust's `url` crate. */
export function encodeQueryComponent(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, "+");
}