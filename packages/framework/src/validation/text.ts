/**
 * Text and address checks: `text.rs` and `addresses.rs` of `laravel-rust-http-0.1.4`.
 * Pure functions on strings; `checks.ts` binds them to a `Field`.
 */

export function alpha(text: string): boolean {
  return /^[\p{L}\p{M}]+$/u.test(text);
}

export function alphaNum(text: string): boolean {
  return /^[\p{L}\p{M}\p{N}]+$/u.test(text);
}

export function alphaDash(text: string): boolean {
  return /^[\p{L}\p{M}\p{N}_-]+$/u.test(text);
}

export function lowercase(text: string): boolean {
  return text.toLowerCase() === text;
}

export function uppercase(text: string): boolean {
  return text.toUpperCase() === text;
}

export function ascii(text: string): boolean {
  return /^[\x00-\x7f]*$/.test(text);
}

/** `text.rs:hex_color`: `#` and 3, 4, 6 or 8 hex digits; one trailing newline is allowed (`$`). */
export function hexColor(text: string): boolean {
  const stripped = text.endsWith("\n") ? text.slice(0, -1) : text;
  return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(stripped);
}

const CROCKFORD = /^[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}$/;

/** `text.rs:ulid`. */
export function ulid(text: string): boolean {
  return text.length === 26 && CROCKFORD.test(text);
}

/** `text.rs:base64`: standard alphabet with padding, and it round-trips. */
export function base64(text: string): boolean {
  if (text === "" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return false;
  try {
    return btoa(atob(text)) === text;
  } catch {
    return false;
  }
}

/** `text.rs:valid_json`. */
export function validJson(text: string): boolean {
  try {
    JSON.parse(text);
  } catch {
    return false;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  // serde_json rejects a lone surrogate escape, which `JSON.parse` accepts.
  if (hasLoneSurrogateEscape(text)) return false;
  for (const char of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "[" || char === "{") {
      depth += 1;
      if (depth >= 512) return false;
    } else if (char === "]" || char === "}") depth -= 1;
  }
  return true;
}

/** Whether a JSON string literal holds a `\\uD800`-style surrogate escape that isn't half of a pair. */
function hasLoneSurrogateEscape(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "\\") { i += 1; continue; }
    if (text[i + 1] !== "u") { i += 2; continue; }
    const unit = parseInt(text.slice(i + 2, i + 6), 16);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(text.slice(i + 6));
      if (!next) return true;
      i += 12;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return true;
    i += 6;
  }
  return false;
}

/** `text.rs:valid_uuid`. `version` `0` is the nil UUID; `1..=8` also checks the RFC 4122 variant. */
export function validUuid(text: string, version: number | undefined): boolean {
  if (text.length !== 36 || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(text)) {
    return false;
  }
  if (version === undefined) return true;
  if (version === 0) return /^[0-]*$/.test(text);
  if (version < 1 || version > 8) return false;
  return /[89abAB]/.test(text[19]!) && text[14] === String(version);
}

/** `text.rs:mac_address`: `aa:bb:cc:dd:ee:ff`, `aa-bb-cc-dd-ee-ff` or `aabb.ccdd.eeff`. */
export function macAddress(text: string): boolean {
  let width: number;
  let separator: string;
  if (text.length === 17 && (text[2] === ":" || text[2] === "-")) {
    width = 3;
    separator = text[2]!;
  } else if (text.length === 14 && text[4] === ".") {
    width = 5;
    separator = ".";
  } else {
    return false;
  }
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (i % width === width - 1 ? char !== separator : !/[0-9a-fA-F]/.test(char)) return false;
  }
  return true;
}

/** `Ipv4Addr::from_str`: four decimal octets, no leading zeros. */
export function ipv4(text: string): boolean {
  const parts = text.split(".");
  return parts.length === 4 && parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

/** `Ipv6Addr::from_str`: eight groups, one `::`, an optional trailing IPv4. */
export function ipv6(text: string): boolean {
  if (!/^[0-9a-fA-F:.]+$/.test(text) || text.includes(":::")) return false;
  const doubles = text.split("::").length - 1;
  if (doubles > 1) return false;
  let groups = 0;
  const count = (side: string): number | undefined => {
    if (side === "") return 0;
    const parts = side.split(":");
    let total = 0;
    for (const [index, part] of parts.entries()) {
      if (part.includes(".")) {
        if (index !== parts.length - 1 || !ipv4(part)) return undefined;
        total += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) total += 1;
      else return undefined;
    }
    return total;
  };
  if (doubles === 1) {
    const [left, right] = text.split("::") as [string, string];
    const l = count(left);
    const r = count(right);
    if (l === undefined || r === undefined) return false;
    groups = l + r;
    return groups <= 7;
  }
  const all = count(text);
  return all === 8;
}

export function ip(text: string): boolean {
  return ipv4(text) || ipv6(text);
}

const ATEXT = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+$/;

/** `EmailAddress::is_valid_local_part`: a dot-atom or a quoted string. */
function validLocalPart(local: string): boolean {
  if (local.startsWith('"') && local.endsWith('"') && local.length >= 2) {
    return /^"([\x20\x21\x23-\x5b\x5d-\x7e]|\\[\x20-\x7e])*"$/.test(local);
  }
  return local.split(".").every((atom) => ATEXT.test(atom));
}

function domainToAscii(domain: string): string | undefined {
  if (domain === "" || /[\s/@?#\\:%]/.test(domain)) return undefined;
  try {
    const host = new URL(`http://${domain}`).hostname;
    return host === "" ? undefined : host;
  } catch {
    return undefined;
  }
}

/** `addresses.rs:valid_email`. */
export function validEmail(value: string): boolean {
  if (/[\p{Cc}]/u.test(value)) return false;
  const at = value.lastIndexOf("@");
  if (at === -1) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const quoted = local.startsWith('"') && local.endsWith('"');
  if (new TextEncoder().encode(local).length > 64 || (!quoted && /[\s()]/u.test(local))) return false;
  const ascii = domainToAscii(domain);
  if (ascii === undefined) return false;
  if (local.length + 1 + ascii.length > 254 || ascii.endsWith(".")) return false;
  const labels = ascii.split(".");
  if (!labels.every((label) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return false;
  const reduced = [...local].map((char) => (char.charCodeAt(0) < 128 ? char : "a")).join("");
  return validLocalPart(reduced);
}

/** `addresses.rs:valid_url`: the scheme must be allowed, and the URL must parse with a host. */
export function validUrl(value: string, schemes: readonly string[]): boolean {
  if (/[\p{Cc}\s\\]/u.test(value)) return false;
  // The `url` crate reports a syntax violation for a bad percent escape, and Laravel's pattern
  // rejects the characters the WHATWG parser would silently encode.
  if (/%(?![0-9a-fA-F]{2})/.test(value) || /["<>`^|{}]/.test(value)) return false;
  const split = value.indexOf("://");
  if (split === -1) return false;
  const scheme = value.slice(0, split);
  const rest = value.slice(split + 3);
  if (!schemes.some((allowed) => allowed.toLowerCase() === scheme.toLowerCase())) return false;
  if ((rest.split(/[/?#]/)[0] ?? "") === "") return false;
  try {
    const url = new URL(value);
    return url.hostname !== "";
  } catch {
    return false;
  }
}
