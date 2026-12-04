/**
 * A small Jinja interpreter for mail templates: `extends` / `block`, `import` / `macro` / `call`,
 * `if` / `for` / `set`, `{{ }}`, and `{%- -%}` whitespace control.
 *
 * No `eval` or `new Function` (`view/engine.ts`). Macro output is markup and is not escaped again.
 * `{{ values }}` are escaped when `autoescape` is on, including `&#039;` for apostrophes
 * (`html.rs:escape`). Text bodies set `autoescape` off (`message.rs` `Format::PlainText`).
 */

import type { Engine, RenderOptions, ViewLoader } from "./engine.ts";
import { escapeHtml } from "./html.ts";

export class Markup {
  readonly html: string;

  constructor(html: string) {
    this.html = html;
  }
  toString(): string {
    return this.html;
  }
}

type Expr =
  | { t: "lit"; value: unknown }
  | { t: "name"; name: string }
  | { t: "get"; object: Expr; key: string }
  | { t: "call"; callee: Expr; args: Arg[] }
  | { t: "not"; value: Expr }
  | { t: "bin"; op: string; left: Expr; right: Expr }
  | { t: "if"; yes: Expr; cond: Expr; no: Expr };

interface Arg {
  name?: string;
  value: Expr;
}

type Node =
  | { kind: "text"; text: string }
  | { kind: "out"; expr: Expr }
  | { kind: "if"; cond: Expr; then: Node[]; elifs: { cond: Expr; body: Node[] }[]; else: Node[] }
  | { kind: "for"; name: string; iter: Expr; body: Node[] }
  | { kind: "set"; name: string; expr: Expr }
  | { kind: "block"; name: string; body: Node[] }
  | { kind: "extends"; name: string }
  | { kind: "import"; view: string; alias: string }
  | { kind: "macro"; name: string; params: { name: string; def?: Expr }[]; body: Node[] }
  | { kind: "call"; callee: Expr; args: Arg[]; body: Node[] };

interface MacroDef {
  params: { name: string; def?: Expr }[];
  body: Node[];
  scope: Scope;
}

type MacroFn = (positional: unknown[], named: Record<string, unknown>, caller?: () => Markup) => Markup;

interface Compiled {
  name: string;
  extends?: string;
  imports: { view: string; alias: string }[];
  macros: { name: string; params: { name: string; def?: Expr }[]; body: Node[] }[];
  blocks: Map<string, Node[]>;
  body: Node[];
}

interface BlockRef {
  nodes: Node[];
  macros: Record<string, MacroFn>;
  imports: Record<string, Record<string, MacroFn>>;
}

interface Scope {
  data: Record<string, unknown>;
  locals: Record<string, unknown>;
  globals: Record<string, unknown>;
  macros: Record<string, MacroFn>;
  imports: Record<string, Record<string, MacroFn>>;
  blocks: Map<string, BlockRef>;
  autoescape: boolean;
  caller?: () => Markup;
}

interface Piece {
  kind: "text" | "expr" | "tag";
  raw: string;
  left: boolean;
  right: boolean;
}

const MACRO = Symbol("laravel.view.macro");
const compiledCache = new Map<string, Compiled>();

export function clearViewCache(): void {
  compiledCache.clear();
}

export const jinja: Engine = {
  render(name, data, loader, options) {
    return renderCompiled(name, data, loader, options);
  },
};

function renderCompiled(name: string, data: Record<string, unknown>, loader: ViewLoader, options: RenderOptions): string {
  const chain: Compiled[] = [];
  const seen = new Set<string>();
  let current: string | undefined = name;
  while (current !== undefined) {
    if (seen.has(current)) throw new Error(`view \`${name}\` extends itself`);
    seen.add(current);
    const compiled = compile(current, loader);
    chain.push(compiled);
    current = compiled.extends;
  }
  const blocks = new Map<string, BlockRef>();
  for (let i = chain.length - 1; i >= 0; i--) {
    const compiled = chain[i]!;
    const scope = baseScope(data, options);
    install(compiled, scope, loader, options);
    for (const [blockName, nodes] of compiled.blocks) {
      blocks.set(blockName, { nodes, macros: scope.macros, imports: scope.imports });
    }
  }
  const root = chain[chain.length - 1]!;
  const scope = baseScope(data, options);
  scope.blocks = blocks;
  install(root, scope, loader, options);
  return renderNodes(root.body, scope);
}

function baseScope(data: Record<string, unknown>, options: RenderOptions): Scope {
  return {
    data,
    locals: {},
    globals: options.globals,
    macros: {},
    imports: {},
    blocks: new Map(),
    autoescape: options.autoescape,
  };
}

function install(compiled: Compiled, scope: Scope, loader: ViewLoader, options: RenderOptions): void {
  for (const macro of compiled.macros) {
    scope.macros[macro.name] = bindMacro(macro, scope);
  }
  for (const imported of compiled.imports) {
    const target = compile(imported.view, loader);
    const importedScope = baseScope(scope.data, options);
    install(target, importedScope, loader, options);
    scope.imports[imported.alias] = importedScope.macros;
  }
}

function bindMacro(macro: { params: { name: string; def?: Expr }[]; body: Node[] }, scope: Scope): MacroFn {
  const fn: MacroFn = (positional, named, caller) => {
    const locals: Record<string, unknown> = {};
    macro.params.forEach((param, index) => {
      if (Object.prototype.hasOwnProperty.call(named, param.name)) locals[param.name] = named[param.name];
      else if (index < positional.length) locals[param.name] = positional[index];
      else if (param.def) locals[param.name] = evalExpr(param.def, scope);
      else locals[param.name] = undefined;
    });
    return new Markup(renderNodes(macro.body, { ...scope, locals, caller }));
  };
  (fn as MacroFn & { [MACRO]?: true })[MACRO] = true;
  return fn;
}

function compile(name: string, loader: ViewLoader): Compiled {
  const source = loader.load(name);
  if (source === undefined) throw new Error(`the view \`${name}\` isn't found`);
  const key = `${name}\0${source}`;
  const cached = compiledCache.get(key);
  if (cached) return cached;
  const nodes = parse(source);
  const compiled: Compiled = {
    name,
    imports: [],
    macros: [],
    blocks: new Map(),
    body: [],
  };
  for (const node of nodes) {
    if (node.kind === "extends") compiled.extends = node.name;
    else if (node.kind === "import") compiled.imports.push({ view: node.view, alias: node.alias });
    else if (node.kind === "macro") compiled.macros.push({ name: node.name, params: node.params, body: node.body });
    else if (node.kind === "block") compiled.blocks.set(node.name, node.body);
    compiled.body.push(node);
  }
  compiledCache.set(key, compiled);
  return compiled;
}

function renderNodes(nodes: Node[], scope: Scope): string {
  let out = "";
  for (const node of nodes) out += renderNode(node, scope);
  return out;
}

function renderNode(node: Node, scope: Scope): string {
  switch (node.kind) {
    case "text":
      return node.text;
    case "out":
      return stringify(evalExpr(node.expr, scope), scope.autoescape);
    case "if": {
      const branch = truthy(evalExpr(node.cond, scope))
        ? node.then
        : node.elifs.find((item) => truthy(evalExpr(item.cond, scope)))?.body ?? (node.else);
      const chosen = truthy(evalExpr(node.cond, scope))
        ? node.then
        : (() => {
            for (const item of node.elifs) {
              if (truthy(evalExpr(item.cond, scope))) return item.body;
            }
            return node.else;
          })();
      void branch;
      return renderNodes(chosen, scope);
    }
    case "for": {
      const list = evalExpr(node.iter, scope);
      if (!Array.isArray(list)) return "";
      let out = "";
      for (const item of list) {
        out += renderNodes(node.body, { ...scope, locals: { ...scope.locals, [node.name]: item } });
      }
      return out;
    }
    case "set":
      scope.locals[node.name] = evalExpr(node.expr, scope);
      return "";
    case "block": {
      const override = scope.blocks.get(node.name);
      if (override && override.nodes !== node.body) {
        return renderNodes(override.nodes, {
          ...scope,
          locals: {},
          macros: { ...scope.macros, ...override.macros },
          imports: { ...scope.imports, ...override.imports },
        });
      }
      return renderNodes(node.body, scope);
    }
    case "call": {
      const fn = evalExpr(node.callee, scope);
      if (typeof fn !== "function") {
        throw new Error(`\`call\` target isn't a macro`);
      }
      const { positional, named } = callArgs(node.args, scope);
      const caller = () => new Markup(renderNodes(node.body, scope));
      return stringify((fn as MacroFn)(positional, named, caller), false);
    }
    case "extends":
    case "import":
    case "macro":
      return "";
    default:
      return "";
  }
}

function stringify(value: unknown, escape: boolean): string {
  if (value instanceof Markup) return value.html;
  if (typeof value === "function") return "";
  if (value == null) return "";
  const text = typeof value === "string" ? value : String(value);
  return escape ? escapeHtml(text) : text;
}

function truthy(value: unknown): boolean {
  if (value == null || value === false || value === "" || value === 0) return false;
  if (Array.isArray(value) && value.length === 0) return false;
  return true;
}

function lookup(scope: Scope, name: string): unknown {
  if (Object.prototype.hasOwnProperty.call(scope.locals, name)) return scope.locals[name];
  if (name === "caller" && scope.caller) return scope.caller;
  if (Object.prototype.hasOwnProperty.call(scope.macros, name)) return scope.macros[name];
  if (Object.prototype.hasOwnProperty.call(scope.imports, name)) return scope.imports[name];
  if (Object.prototype.hasOwnProperty.call(scope.data, name)) return scope.data[name];
  if (Object.prototype.hasOwnProperty.call(scope.globals, name)) return scope.globals[name];
  return undefined;
}

function evalExpr(expr: Expr, scope: Scope): unknown {
  switch (expr.t) {
    case "lit":
      return expr.value;
    case "name":
      return lookup(scope, expr.name);
    case "get": {
      const object = evalExpr(expr.object, scope);
      if (object == null) return undefined;
      if (typeof object === "function") return undefined;
      return (object as Record<string, unknown>)[expr.key];
    }
    case "call": {
      const callee = evalExpr(expr.callee, scope);
      if (typeof callee !== "function") {
        throw new Error(`\`${describe(expr.callee)}\` isn't callable`);
      }
      const { positional, named } = callArgs(expr.args, scope);
      if ((callee as { [MACRO]?: true })[MACRO]) return (callee as MacroFn)(positional, named);
      return (callee as (...args: unknown[]) => unknown)(...positional);
    }
    case "not":
      return !truthy(evalExpr(expr.value, scope));
    case "bin":
      return binary(expr.op, evalExpr(expr.left, scope), evalExpr(expr.right, scope));
    case "if":
      return truthy(evalExpr(expr.cond, scope)) ? evalExpr(expr.yes, scope) : evalExpr(expr.no, scope);
    default:
      return undefined;
  }
}

function callArgs(args: Arg[], scope: Scope): { positional: unknown[]; named: Record<string, unknown> } {
  const positional: unknown[] = [];
  const named: Record<string, unknown> = {};
  for (const arg of args) {
    const value = evalExpr(arg.value, scope);
    if (arg.name === undefined) positional.push(value);
    else named[arg.name] = value;
  }
  return { positional, named };
}

function binary(op: string, left: unknown, right: unknown): unknown {
  switch (op) {
    case "==": return left === right;
    case "!=": return left !== right;
    case "<": return (left as number) < (right as number);
    case ">": return (left as number) > (right as number);
    case "<=": return (left as number) <= (right as number);
    case ">=": return (left as number) >= (right as number);
    case "and": return truthy(left) ? right : left;
    case "or": return truthy(left) ? left : right;
    case "+": return (left as number) + (right as number);
    case "-": return (left as number) - (right as number);
    case "*": return (left as number) * (right as number);
    case "/": return (left as number) / (right as number);
    default: return undefined;
  }
}

function describe(expr: Expr): string {
  if (expr.t === "name") return expr.name;
  if (expr.t === "get") return `${describe(expr.object)}.${expr.key}`;
  return "expression";
}

function parse(source: string): Node[] {
  const pieces = applyStrips(scan(source));
  return parsePieces(pieces, 0, () => false).nodes;
}

function parsePieces(pieces: Piece[], start: number, stop: (keyword: string, raw: string) => boolean): { nodes: Node[]; index: number; stopped?: string } {
  const nodes: Node[] = [];
  let i = start;
  while (i < pieces.length) {
    const piece = pieces[i]!;
    if (piece.kind === "text") {
      if (piece.raw !== "") nodes.push({ kind: "text", text: piece.raw });
      i += 1;
      continue;
    }
    if (piece.kind === "expr") {
      nodes.push({ kind: "out", expr: parseExpr(piece.raw) });
      i += 1;
      continue;
    }
    const keyword = tagKeyword(piece.raw);
    if (stop(keyword, piece.raw)) return { nodes, index: i, stopped: keyword };
    if (keyword === "if") {
      const cond = parseExpr(piece.raw.slice(2).trim());
      const then = parsePieces(pieces, i + 1, (word) => word === "elif" || word === "else" || word === "endif");
      const elifs: { cond: Expr; body: Node[] }[] = [];
      let elseBody: Node[] = [];
      i = then.index;
      while (i < pieces.length && tagKeyword(pieces[i]!.raw) === "elif") {
        const elifCond = parseExpr(pieces[i]!.raw.slice(4).trim());
        const body = parsePieces(pieces, i + 1, (word) => word === "elif" || word === "else" || word === "endif");
        elifs.push({ cond: elifCond, body: body.nodes });
        i = body.index;
      }
      if (i < pieces.length && tagKeyword(pieces[i]!.raw) === "else") {
        const body = parsePieces(pieces, i + 1, (word) => word === "endif");
        elseBody = body.nodes;
        i = body.index;
      }
      if (i >= pieces.length || tagKeyword(pieces[i]!.raw) !== "endif") {
        throw new Error("a view `{% if %}` is missing `{% endif %}`");
      }
      nodes.push({ kind: "if", cond, then: then.nodes, elifs, else: elseBody });
      i += 1;
      continue;
    }
    if (keyword === "for") {
      const match = /^for\s+([A-Za-z_][\w]*)\s+in\s+([\s\S]+)$/.exec(piece.raw.trim());
      if (!match) throw new Error(`couldn't read \`{% ${piece.raw.trim()} %}\``);
      const body = parsePieces(pieces, i + 1, (word) => word === "endfor");
      if (body.stopped !== "endfor") throw new Error("a view `{% for %}` is missing `{% endfor %}`");
      nodes.push({ kind: "for", name: match[1]!, iter: parseExpr(match[2]!), body: body.nodes });
      i = body.index + 1;
      continue;
    }
    if (keyword === "set") {
      const match = /^set\s+([A-Za-z_][\w]*)\s*=\s*([\s\S]+)$/.exec(piece.raw.trim());
      if (!match) throw new Error(`couldn't read \`{% ${piece.raw.trim()} %}\``);
      nodes.push({ kind: "set", name: match[1]!, expr: parseExpr(match[2]!) });
      i += 1;
      continue;
    }
    if (keyword === "block") {
      const match = /^block\s+([A-Za-z_][\w]*)\s*$/.exec(piece.raw.trim());
      if (!match) throw new Error(`couldn't read \`{% ${piece.raw.trim()} %}\``);
      const body = parsePieces(pieces, i + 1, (word) => word === "endblock");
      if (body.stopped !== "endblock") throw new Error(`a view block \`${match[1]}\` is missing \`{% endblock %}\``);
      nodes.push({ kind: "block", name: match[1]!, body: body.nodes });
      i = body.index + 1;
      continue;
    }
    if (keyword === "extends") {
      const match = /^extends\s+(['"])([\s\S]*?)\1\s*$/.exec(piece.raw.trim());
      if (!match) throw new Error(`couldn't read \`{% ${piece.raw.trim()} %}\``);
      nodes.push({ kind: "extends", name: match[2]! });
      i += 1;
      continue;
    }
    if (keyword === "import") {
      const match = /^import\s+(['"])([\s\S]*?)\1\s+as\s+([A-Za-z_][\w]*)\s*$/.exec(piece.raw.trim());
      if (!match) throw new Error(`couldn't read \`{% ${piece.raw.trim()} %}\``);
      nodes.push({ kind: "import", view: match[2]!, alias: match[3]! });
      i += 1;
      continue;
    }
    if (keyword === "macro") {
      const match = /^macro\s+([A-Za-z_][\w]*)\s*\(([\s\S]*)\)\s*$/.exec(piece.raw.trim());
      if (!match) throw new Error(`couldn't read \`{% ${piece.raw.trim()} %}\``);
      const body = parsePieces(pieces, i + 1, (word) => word === "endmacro");
      if (body.stopped !== "endmacro") throw new Error(`a view macro \`${match[1]}\` is missing \`{% endmacro %}\``);
      nodes.push({ kind: "macro", name: match[1]!, params: parseParams(match[2]!), body: body.nodes });
      i = body.index + 1;
      continue;
    }
    if (keyword === "call") {
      const inner = piece.raw.trim().slice(4).trim();
      const body = parsePieces(pieces, i + 1, (word) => word === "endcall");
      if (body.stopped !== "endcall") throw new Error("a view `{% call %}` is missing `{% endcall %}`");
      const call = parseCall(inner);
      nodes.push({ kind: "call", callee: call.callee, args: call.args, body: body.nodes });
      i = body.index + 1;
      continue;
    }
    throw new Error(`views don't understand \`{% ${keyword} %}\``);
  }
  return { nodes, index: i };
}

function tagKeyword(raw: string): string {
  const trimmed = raw.trim();
  const end = trimmed.search(/[\s(]/);
  return (end === -1 ? trimmed : trimmed.slice(0, end)).toLowerCase();
}

function scan(source: string): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;
  while (i < source.length) {
    const next = nextOpen(source, i);
    if (next === -1) {
      pieces.push({ kind: "text", raw: source.slice(i), left: false, right: false });
      break;
    }
    if (next > i) pieces.push({ kind: "text", raw: source.slice(i, next), left: false, right: false });
    if (source.startsWith("{#", next)) {
      const end = source.indexOf("#}", next + 2);
      if (end === -1) throw new Error("a view comment is missing `#}`");
      const body = source.slice(next + 2, end);
      pieces.push({ kind: "text", raw: "", left: body.startsWith("-"), right: body.endsWith("-") });
      i = end + 2;
      continue;
    }
    const expr = source.startsWith("{{", next);
    const close = expr ? "}}" : "%}";
    const end = source.indexOf(close, next + 2);
    if (end === -1) throw new Error(expr ? "a view `{{` is missing `}}`" : "a view `{%` is missing `%}`");
    let body = source.slice(next + 2, end);
    const left = body.startsWith("-");
    const right = body.endsWith("-");
    if (left) body = body.slice(1);
    if (right) body = body.slice(0, -1);
    pieces.push({ kind: expr ? "expr" : "tag", raw: body.trim(), left, right });
    i = end + 2;
  }
  return pieces;
}

function nextOpen(source: string, from: number): number {
  const comment = source.indexOf("{#", from);
  const expr = source.indexOf("{{", from);
  const tag = source.indexOf("{%", from);
  const found = [comment, expr, tag].filter((index) => index !== -1);
  return found.length === 0 ? -1 : Math.min(...found);
}

function applyStrips(pieces: Piece[]): Piece[] {
  return pieces.map((piece, index) => {
    if (piece.kind !== "text") return piece;
    let text = piece.raw;
    const previous = pieces[index - 1];
    const next = pieces[index + 1];
    if (previous?.right) text = text.trimStart();
    if (next?.left) text = text.trimEnd();
    return { ...piece, raw: text };
  });
}

function parseParams(source: string): { name: string; def?: Expr }[] {
  const params: { name: string; def?: Expr }[] = [];
  for (const part of splitArgs(source)) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) params.push({ name: trimmed });
    else params.push({ name: trimmed.slice(0, eq).trim(), def: parseExpr(trimmed.slice(eq + 1).trim()) });
  }
  return params;
}

function parseCall(source: string): { callee: Expr; args: Arg[] } {
  const open = source.lastIndexOf("(");
  const close = source.endsWith(")") ? source.length - 1 : -1;
  if (open === -1 || close === -1) throw new Error(`couldn't read \`{% call ${source} %}\``);
  return { callee: parseExpr(source.slice(0, open).trim()), args: parseArgList(source.slice(open + 1, close)) };
}

function parseExpr(source: string): Expr {
  const tokens = tokenize(source);
  const parsed = parseTernary(tokens, 0);
  if (parsed.index !== tokens.length) throw new Error(`couldn't read \`${source.trim()}\` in a view`);
  return parsed.expr;
}

interface Tok { kind: "num" | "str" | "name" | "op" | "punct"; value: string }

function tokenize(source: string): Tok[] {
  const tokens: Tok[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      let value = "";
      i += 1;
      while (i < source.length && source[i] !== char) {
        if (source[i] === "\\" && i + 1 < source.length) {
          value += source[i + 1];
          i += 2;
          continue;
        }
        value += source[i];
        i += 1;
      }
      i += 1;
      tokens.push({ kind: "str", value });
      continue;
    }
    if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      const match = /^[0-9]*\.?[0-9]+/.exec(source.slice(i));
      if (!match) throw new Error(`couldn't read \`${source}\` in a view`);
      tokens.push({ kind: "num", value: match[0] });
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][\w]*/.exec(source.slice(i))!;
      tokens.push({ kind: "name", value: match[0] });
      i += match[0].length;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=") {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }
    if ("<>+-*/".includes(char)) {
      tokens.push({ kind: "op", value: char });
      i += 1;
      continue;
    }
    if ("().,=".includes(char)) {
      tokens.push({ kind: "punct", value: char });
      i += 1;
      continue;
    }
    throw new Error(`unexpected \`${char}\` in a view expression`);
  }
  return tokens;
}

function parseTernary(tokens: Tok[], index: number): { expr: Expr; index: number } {
  const yes = parseOr(tokens, index);
  if (tokens[yes.index]?.kind === "name" && tokens[yes.index]?.value === "if") {
    const cond = parseOr(tokens, yes.index + 1);
    if (tokens[cond.index]?.value !== "else") throw new Error("a view `if` expression is missing `else`");
    const no = parseTernary(tokens, cond.index + 1);
    return { expr: { t: "if", yes: yes.expr, cond: cond.expr, no: no.expr }, index: no.index };
  }
  return yes;
}

function parseOr(tokens: Tok[], index: number): { expr: Expr; index: number } {
  let left = parseAnd(tokens, index);
  while (isWord(tokens[left.index], "or")) {
    const right = parseAnd(tokens, left.index + 1);
    left = { expr: { t: "bin", op: "or", left: left.expr, right: right.expr }, index: right.index };
  }
  return left;
}

function parseAnd(tokens: Tok[], index: number): { expr: Expr; index: number } {
  let left = parseNot(tokens, index);
  while (isWord(tokens[left.index], "and")) {
    const right = parseNot(tokens, left.index + 1);
    left = { expr: { t: "bin", op: "and", left: left.expr, right: right.expr }, index: right.index };
  }
  return left;
}

function parseNot(tokens: Tok[], index: number): { expr: Expr; index: number } {
  if (isWord(tokens[index], "not")) {
    const value = parseNot(tokens, index + 1);
    return { expr: { t: "not", value: value.expr }, index: value.index };
  }
  return parseCompare(tokens, index);
}

function parseCompare(tokens: Tok[], index: number): { expr: Expr; index: number } {
  let left = parseSum(tokens, index);
  const op = tokens[left.index];
  if (op?.kind === "op" && ["==", "!=", "<", ">", "<=", ">="].includes(op.value)) {
    const right = parseSum(tokens, left.index + 1);
    left = { expr: { t: "bin", op: op.value, left: left.expr, right: right.expr }, index: right.index };
  }
  return left;
}

function parseSum(tokens: Tok[], index: number): { expr: Expr; index: number } {
  let left = parseProduct(tokens, index);
  while (tokens[left.index]?.kind === "op" && (tokens[left.index]?.value === "+" || tokens[left.index]?.value === "-")) {
    const op = tokens[left.index]!.value;
    const right = parseProduct(tokens, left.index + 1);
    left = { expr: { t: "bin", op, left: left.expr, right: right.expr }, index: right.index };
  }
  return left;
}

function parseProduct(tokens: Tok[], index: number): { expr: Expr; index: number } {
  let left = parseUnary(tokens, index);
  while (tokens[left.index]?.kind === "op" && (tokens[left.index]?.value === "*" || tokens[left.index]?.value === "/")) {
    const op = tokens[left.index]!.value;
    const right = parseUnary(tokens, left.index + 1);
    left = { expr: { t: "bin", op, left: left.expr, right: right.expr }, index: right.index };
  }
  return left;
}

function parseUnary(tokens: Tok[], index: number): { expr: Expr; index: number } {
  if (tokens[index]?.kind === "op" && tokens[index]?.value === "-") {
    const value = parseUnary(tokens, index + 1);
    return { expr: { t: "bin", op: "-", left: { t: "lit", value: 0 }, right: value.expr }, index: value.index };
  }
  return parsePrimary(tokens, index);
}

function parsePrimary(tokens: Tok[], index: number): { expr: Expr; index: number } {
  const token = tokens[index];
  if (token === undefined) throw new Error("a view expression ended early");
  let expr: Expr;
  let i = index + 1;
  if (token.kind === "num") expr = { t: "lit", value: Number(token.value) };
  else if (token.kind === "str") expr = { t: "lit", value: token.value };
  else if (token.kind === "name" && token.value === "true") expr = { t: "lit", value: true };
  else if (token.kind === "name" && token.value === "false") expr = { t: "lit", value: false };
  else if (token.kind === "name" && token.value === "none") expr = { t: "lit", value: null };
  else if (token.kind === "name") expr = { t: "name", name: token.value };
  else if (token.kind === "punct" && token.value === "(") {
    const inner = parseTernary(tokens, index + 1);
    if (tokens[inner.index]?.value !== ")") throw new Error("a view expression is missing `)`");
    expr = inner.expr;
    i = inner.index + 1;
  } else {
    throw new Error(`couldn't read \`${token.value}\` in a view`);
  }
  while (i < tokens.length) {
    const next = tokens[i]!;
    if (next.kind === "punct" && next.value === ".") {
      const key = tokens[i + 1];
      if (key?.kind !== "name") throw new Error("a view attribute is missing its name");
      expr = { t: "get", object: expr, key: key.value };
      i += 2;
      continue;
    }
    if (next.kind === "punct" && next.value === "(") {
      const args: Arg[] = [];
      i += 1;
      if (tokens[i]?.value !== ")") {
        while (i < tokens.length) {
          const named = tokens[i]?.kind === "name" && tokens[i + 1]?.value === "=";
          const name = named ? tokens[i]!.value : undefined;
          if (named) i += 2;
          const value = parseTernary(tokens, i);
          args.push({ name, value: value.expr });
          i = value.index;
          if (tokens[i]?.value === ",") {
            i += 1;
            continue;
          }
          break;
        }
      }
      if (tokens[i]?.value !== ")") throw new Error("a view call is missing `)`");
      expr = { t: "call", callee: expr, args };
      i += 1;
      continue;
    }
    break;
  }
  return { expr, index: i };
}

function parseArgList(source: string): Arg[] {
  if (source.trim() === "") return [];
  return splitArgs(source).map((part) => {
    const eq = findNamedEq(part);
    if (eq === -1) return { value: parseExpr(part.trim()) };
    return { name: part.slice(0, eq).trim(), value: parseExpr(part.slice(eq + 1).trim()) };
  });
}

function findNamedEq(part: string): number {
  const eq = part.indexOf("=");
  if (eq <= 0) return -1;
  const name = part.slice(0, eq).trim();
  return /^[A-Za-z_][\w]*$/.test(name) ? eq : -1;
}

function splitArgs(source: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (quote) {
      current += char;
      if (char === "\\" ) {
        current += source[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim() !== "") parts.push(current);
  return parts;
}

function isWord(token: Tok | undefined, word: string): boolean {
  return token?.kind === "name" && token.value === word;
}
