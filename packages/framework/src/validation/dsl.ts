/**
 * The attribute grammar of `#[validate(..)]` (laravel-rust-validation-macros `entries.rs`,
 * `builtins.rs`), as a small recursive-descent parser over a string. TypeScript has no derive
 * macros and no attributes, so a field's rules are written as the body of the attribute:
 * `"required, max_length(255).message('Too long.'), each(required).label('tag')"`.
 *
 * The parser is deliberately a port of syn's behaviour for these inputs: the same tokens
 * (identifiers, string and number literals, `r"raw"` strings, `::` paths with `<T>` generics,
 * `.method()` chains), and the same `DeclarationError` messages the macro reports at compile
 * time.
 */
export class DeclarationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeclarationError";
  }
}

type Token =
  | { t: "ident"; v: string }
  | { t: "str"; v: string }
  | { t: "num"; v: string; float: boolean }
  | { t: "punct"; v: string };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/.test(c)) { i += 1; continue; }
    const raw = /^r(#*)"/.exec(source.slice(i));
    if (raw) {
      const close = `"${raw[1]}`;
      const start = i + raw[0].length;
      const end = source.indexOf(close, start);
      if (end === -1) throw new DeclarationError("unterminated raw string literal");
      tokens.push({ t: "str", v: source.slice(start, end) });
      i = end + close.length;
      continue;
    }
    if (c === '"' || c === "'") {
      let value = "";
      i += 1;
      for (;;) {
        const d = source[i];
        if (d === undefined) throw new DeclarationError("unterminated string literal");
        if (d === c) break;
        if (d === "\\") {
          const e = source[i + 1];
          value += e === "n" ? "\n" : e === "t" ? "\t" : e === "r" ? "\r" : e === "0" ? "\0" : e ?? "";
          i += 2;
          continue;
        }
        value += d;
        i += 1;
      }
      i += 1;
      tokens.push({ t: "str", v: value });
      continue;
    }
    const num = /^(\d[\d_]*)(\.\d[\d_]*)?([eE][+-]?\d+)?/.exec(source.slice(i));
    if (num) {
      tokens.push({ t: "num", v: num[0].replaceAll("_", ""), float: num[2] !== undefined || num[3] !== undefined });
      i += num[0].length;
      continue;
    }
    const ident = /^(?:r#)?[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
    if (ident) {
      tokens.push({ t: "ident", v: ident[0].replace(/^r#/, "") });
      i += ident[0].length;
      continue;
    }
    if (source.startsWith("::", i)) { tokens.push({ t: "punct", v: "::" }); i += 2; continue; }
    tokens.push({ t: "punct", v: c });
    i += 1;
  }
  return tokens;
}

/** A parsed literal or expression. `src` is its source text, which messages and docs quote. */
export type Expr =
  | { k: "str"; v: string; src: string }
  | { k: "num"; v: string; float: boolean; negative: boolean; src: string }
  | { k: "bool"; v: boolean; src: string }
  | { k: "null"; src: string }
  | { k: "array"; items: Expr[]; src: string }
  | { k: "path"; segments: string[]; generics: string[]; src: string }
  | { k: "call"; func: Expr; args: Expr[]; src: string }
  | { k: "method"; receiver: Expr; method: string; args: Expr[]; src: string }
  | { k: "assign"; left: Expr; right: Expr; src: string }
  | { k: "field"; base: Expr; name: string; src: string };

export class Parser {
  readonly tokens: Token[];
  pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  static of(source: string): Parser {
    return new Parser(tokenize(source));
  }

  get done(): boolean { return this.pos >= this.tokens.length; }
  peek(offset = 0): Token | undefined { return this.tokens[this.pos + offset]; }
  isPunct(v: string, offset = 0): boolean { const t = this.peek(offset); return t?.t === "punct" && t.v === v; }
  isIdent(offset = 0): boolean { return this.peek(offset)?.t === "ident"; }
  next(): Token | undefined { return this.tokens[this.pos++]; }

  /** A `( .. )` group's tokens as a sub-parser, or `undefined` when no group follows. */
  group(): Parser | undefined {
    if (!this.isPunct("(")) return undefined;
    let depth = 0;
    const start = this.pos + 1;
    for (let i = this.pos; i < this.tokens.length; i += 1) {
      const t = this.tokens[i]!;
      if (t.t === "punct" && (t.v === "(" || t.v === "[")) depth += 1;
      if (t.t === "punct" && (t.v === ")" || t.v === "]")) {
        depth -= 1;
        if (depth === 0) {
          this.pos = i + 1;
          return new Parser(this.tokens.slice(start, i));
        }
      }
    }
    throw new DeclarationError("unclosed delimiter");
  }

  commaSeparated<T>(each: (p: Parser) => T): T[] {
    const items: T[] = [];
    while (!this.done) {
      items.push(each(this));
      if (this.done) break;
      if (!this.isPunct(",")) throw new DeclarationError("expected `,`");
      this.pos += 1;
    }
    return items;
  }

  /** `syn::Expr` for the shapes the attribute accepts. */
  expr(): Expr {
    const start = this.pos;
    let left = this.#postfix();
    if (this.isPunct("=") && !this.isPunct("=", 1)) {
      this.pos += 1;
      const right = this.expr();
      left = { k: "assign", left, right, src: this.#text(start) };
    }
    return left;
  }

  #text(start: number): string {
    return this.tokens.slice(start, this.pos).map((t) => (t.t === "str" ? JSON.stringify(t.v) : t.v)).join(" ");
  }

  #primary(): Expr {
    const start = this.pos;
    const token = this.next();
    if (token === undefined) throw new DeclarationError("unexpected end of input");
    if (token.t === "str") return { k: "str", v: token.v, src: JSON.stringify(token.v) };
    if (token.t === "num") return { k: "num", v: token.v, float: token.float, negative: false, src: token.v };
    if (token.t === "punct" && token.v === "-") {
      const n = this.next();
      if (n?.t !== "num") throw new DeclarationError("expected a number after `-`");
      return { k: "num", v: n.v, float: n.float, negative: true, src: `-${n.v}` };
    }
    if (token.t === "punct" && token.v === "[") {
      const items: Expr[] = [];
      while (!this.isPunct("]")) {
        items.push(this.expr());
        if (this.isPunct(",")) this.pos += 1;
        else break;
      }
      if (!this.isPunct("]")) throw new DeclarationError("expected `]`");
      this.pos += 1;
      return { k: "array", items, src: this.#text(start) };
    }
    if (token.t === "ident") {
      if (token.v === "true" || token.v === "false") return { k: "bool", v: token.v === "true", src: token.v };
      if (token.v === "null") return { k: "null", src: "null" };
      const segments = [token.v];
      const generics: string[] = [];
      while (this.isPunct("::")) {
        this.pos += 1;
        if (this.isPunct("<")) {
          this.pos += 1;
          let depth = 1;
          let text = "";
          while (depth > 0) {
            const g = this.next();
            if (g === undefined) throw new DeclarationError("expected `>`");
            if (g.t === "punct" && g.v === "<") depth += 1;
            else if (g.t === "punct" && g.v === ">") { depth -= 1; if (depth === 0) break; }
            text += g.v;
          }
          generics.push(text);
        } else {
          const part = this.next();
          if (part?.t !== "ident") throw new DeclarationError("expected an identifier after `::`");
          segments.push(part.v);
        }
      }
      return { k: "path", segments, generics, src: this.#text(start) };
    }
    throw new DeclarationError(`unexpected token \`${token.v}\``);
  }

  #postfix(): Expr {
    const start = this.pos;
    let expr = this.#primary();
    for (;;) {
      if (this.isPunct("(") && (expr.k === "path" || expr.k === "method" || expr.k === "call")) {
        const group = this.group()!;
        expr = { k: "call", func: expr, args: group.commaSeparated((p) => p.expr()), src: this.#text(start) };
      } else if (this.isPunct(".") && this.isIdent(1)) {
        this.pos += 1;
        const name = (this.next() as { v: string }).v;
        if (this.isPunct("(")) {
          const group = this.group()!;
          expr = { k: "method", receiver: expr, method: name, args: group.commaSeparated((p) => p.expr()), src: this.#text(start) };
        } else {
          expr = { k: "field", base: expr, name, src: this.#text(start) };
        }
      } else {
        return expr;
      }
    }
  }
}
