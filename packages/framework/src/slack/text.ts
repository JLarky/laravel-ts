/**
 * `laravel-rust-notifications-0.1.4/src/slack/text.rs`.
 */

export class Markdown {
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
  }

  static raw(markup: string): Markdown {
    return new Markdown(markup);
  }

  asStr(): string {
    return this.#text;
  }
}

export type IntoMarkdown = string | number | Markdown;

export function escape(text: string): string {
  let escaped = "";
  for (const character of text) {
    if (character === "&") escaped += "&amp;";
    else if (character === "<") escaped += "&lt;";
    else if (character === ">") escaped += "&gt;";
    else escaped += character;
  }
  return escaped;
}

export function intoMarkdown(value: IntoMarkdown): Markdown {
  if (value instanceof Markdown) return value;
  return new Markdown(escape(String(value)));
}

function linkPart(value: string): string {
  return value.replaceAll("|", "%7C").replaceAll("<", "%3C").replaceAll(">", "%3E");
}

export function mention(userId: string): Markdown {
  return Markdown.raw(`<@${linkPart(userId)}>`);
}

export function link(url: string, label: IntoMarkdown = url): Markdown {
  const text = label instanceof Markdown ? label.asStr() : escape(String(label));
  return Markdown.raw(`<${linkPart(url)}|${text}>`);
}

export function date(unixSeconds: number): Markdown {
  const fallback = new Date(unixSeconds * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  return Markdown.raw(`<!date^${Math.floor(unixSeconds)}^{date_short_pretty} at {time}|${fallback}>`);
}

/** Format a template with `{name}` placeholders; escapes non-markdown values. */
export function markdown(parts: TemplateStringsArray, ...values: IntoMarkdown[]): Markdown {
  let out = "";
  for (let index = 0; index < parts.length; index++) {
    out += parts[index];
    if (index < values.length) out += intoMarkdown(values[index]!).asStr();
  }
  return Markdown.raw(out);
}