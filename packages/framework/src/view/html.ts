/**
 * HTML escape and the lenient start-tag reader mail's text body uses.
 * `laravel-rust-core-0.1.4/src/html.rs`.
 */

/** `html.rs:escape` — content and quoted attributes. Apostrophe is `&#039;`. */
export function escapeHtml(text: string): string {
  let out = "";
  for (const char of text) {
    switch (char) {
      case "&": out += "&amp;"; break;
      case "<": out += "&lt;"; break;
      case ">": out += "&gt;"; break;
      case '"': out += "&quot;"; break;
      case "'": out += "&#039;"; break;
      default: out += char;
    }
  }
  return out;
}

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  bull: "•",
  middot: "·",
  euro: "€",
  pound: "£",
};

/** `html.rs:decode`. Named entities email markup uses, plus numeric references. */
export function decodeEntities(text: string): string {
  let decoded = "";
  let rest = text;
  while (rest.length > 0) {
    const start = rest.indexOf("&");
    if (start === -1) {
      decoded += rest;
      break;
    }
    decoded += rest.slice(0, start);
    rest = rest.slice(start);
    const semi = rest.indexOf(";", 1);
    const length = semi === -1 ? -1 : semi;
    const character = length >= 1 && length <= 11 ? namedCharacter(rest.slice(1, length)) : undefined;
    if (character !== undefined && length >= 1) {
      decoded += character;
      rest = rest.slice(length + 1);
    } else {
      decoded += "&";
      rest = rest.slice(1);
    }
  }
  return decoded;
}

function namedCharacter(name: string): string | undefined {
  if (name.startsWith("#")) {
    const hex = name[1] === "x" || name[1] === "X";
    const digits = hex ? name.slice(2) : name.slice(1);
    if (digits === "" || (hex ? /[^0-9a-fA-F]/.test(digits) : /[^0-9]/.test(digits))) return undefined;
    const code = Number.parseInt(digits, hex ? 16 : 10);
    if (!Number.isFinite(code)) return undefined;
    try {
      return String.fromCodePoint(code);
    } catch {
      return undefined;
    }
  }
  return NAMED[name];
}

export interface StartTag {
  name: string;
  attributes: [string, string][];
  selfClosed: boolean;
}

/** `html.rs:start_tag`. `tag` is the markup after `<`. Names are lowercase; values are decoded. */
export function startTag(tag: string): { tag: StartTag; rest: string } {
  const nameEnd = indexOf(tag, (char) => /\s/.test(char) || char === ">" || char === "/");
  const parsed: StartTag = {
    name: tag.slice(0, nameEnd).toLowerCase(),
    attributes: [],
    selfClosed: false,
  };
  let rest = tag.slice(nameEnd);
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("/>")) return { tag: { ...parsed, selfClosed: true }, rest: rest.slice(2) };
    if (rest.startsWith(">")) return { tag: parsed, rest: rest.slice(1) };
    if (rest === "") return { tag: parsed, rest };
    if (rest.startsWith("/")) {
      rest = rest.slice(1);
      continue;
    }
    const attribute = readAttribute(rest);
    if (attribute.name !== "") parsed.attributes.push([attribute.name, attribute.value]);
    rest = attribute.rest;
  }
}

function readAttribute(markup: string): { name: string; value: string; rest: string } {
  const nameEnd = indexOf(markup, (char) => /\s/.test(char) || char === "=" || char === ">" || char === "/");
  const name = markup.slice(0, nameEnd).toLowerCase();
  let rest = markup.slice(nameEnd).trimStart();
  if (!rest.startsWith("=")) return { name, value: "", rest };
  rest = rest.slice(1).trimStart();
  const quote = rest[0];
  if (quote === '"' || quote === "'") {
    const inner = rest.slice(1);
    const end = inner.indexOf(quote);
    const value = end === -1 ? inner : inner.slice(0, end);
    return { name, value: decodeEntities(value), rest: end === -1 ? "" : inner.slice(end + 1) };
  }
  const end = indexOf(rest, (char) => /\s/.test(char) || char === ">");
  return { name, value: decodeEntities(rest.slice(0, end)), rest: rest.slice(end) };
}

function indexOf(text: string, match: (char: string) => boolean): number {
  for (let i = 0; i < text.length; i++) {
    if (match(text[i]!)) return i;
  }
  return text.length;
}
