/**
 * `Rule::regex` compiles a Rust `regex` pattern. JavaScript's `RegExp` differs in two ways that
 * matter to the rules: Rust has no look-around and no backreferences, so a pattern that uses
 * them is rejected here (it would be a compile error in Rust), and Rust spells the anchors
 * `\A` and `\z`. Everything else is passed to a Unicode-mode `RegExp`.
 */
export class RegexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegexError";
  }
}

export function compileRegex(pattern: string): RegExp {
  let source = "";
  let flags = "u";
  let inClass = false;
  let rest = pattern;
  // A leading `(?i)`-style group sets flags for the whole pattern.
  const lead = /^\(\?([imsU]+)\)/.exec(rest);
  if (lead) {
    for (const flag of lead[1]!) {
      if (flag === "U") throw new RegexError("the `U` regex flag is not supported");
      if (!flags.includes(flag)) flags += flag;
    }
    rest = rest.slice(lead[0].length);
  }
  for (let i = 0; i < rest.length; i += 1) {
    const char = rest[i]!;
    if (char === "\\") {
      const next = rest[i + 1];
      if (next === undefined) throw new RegexError("incomplete escape sequence, reached end of pattern prematurely");
      if (!inClass && /[1-9]/.test(next)) throw new RegexError("backreferences are not supported");
      if (next === "k") throw new RegexError("backreferences are not supported");
      if (next === "A") source += "^";
      else if (next === "z") source += "$(?![\\s\\S])";
      else if (next === "p" || next === "P") {
        if (rest[i + 2] === "{") {
          source += `\\${next}`;
        } else {
          source += `\\${next}{${rest[i + 2]}}`;
          i += 1;
        }
      } else source += `\\${next}`;
      i += 1;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      source += char;
      continue;
    }
    if (char === "[") {
      inClass = true;
      source += char;
      if (rest[i + 1] === "^") {
        source += "^";
        i += 1;
      }
      if (rest[i + 1] === "]") {
        source += "\\]";
        i += 1;
      }
      continue;
    }
    if (char === "(" && rest[i + 1] === "?") {
      if (/^\(\?<?[=!]/.test(rest.slice(i))) throw new RegexError("look-around is not supported");
      // `(?P<name>`, `(?<name>` and `(?:` pass through (Rust's `(?P<` becomes JS's `(?<`).
      if (rest.startsWith("(?P<", i)) {
        source += "(?<";
        i += 3;
        continue;
      }
    }
    source += char;
  }
  if (inClass) throw new RegexError("unclosed character class");
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new RegexError(error instanceof Error ? error.message : String(error));
  }
}
