const SEGMENT_SAFE = /[^A-Za-z0-9\-._~]/g;
const RESERVED = /[\x00-\x1f\x20"<>\x5c^`{|}]/g;

function pctEncode(value: string, pattern: RegExp): string {
  return value.replace(pattern, (ch) => encodeURIComponent(ch));
}

/** `template.rs:17` */
export function expand(url: string, parameters?: readonly (readonly [string, string])[]): string {
  if (!parameters?.length) return url;

  let expanded = "";
  let rest = url;
  while (true) {
    const start = rest.indexOf("{");
    if (start === -1) break;
    const end = rest.indexOf("}", start);
    if (end === -1) {
      expanded += rest;
      rest = "";
      break;
    }
    expanded += rest.slice(0, start);
    const placeholder = rest.slice(start + 1, end);
    const reserved = placeholder.startsWith("+");
    const name = reserved ? placeholder.slice(1) : placeholder;
    const entry = [...parameters].reverse().find(([key]) => key === name);
    if (!entry) {
      throw new Error(
        `the HTTP request's URL has a \`{${placeholder}}\` placeholder without a value: give it one with \`url_parameters\``,
      );
    }
    const value = entry[1];
    if (reserved) {
      expanded += pctEncode(value, RESERVED);
    } else {
      if (value === "." || value === ".." || value === "") {
        throw new Error(`the URL parameter \`${name}\` can't be \`${value}\``);
      }
      expanded += pctEncode(value, SEGMENT_SAFE);
    }
    rest = rest.slice(end + 1);
  }
  expanded += rest;
  return expanded;
}