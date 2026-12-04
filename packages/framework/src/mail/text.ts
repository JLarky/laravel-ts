/**
 * Plain text from an email's text-render HTML.
 * `laravel-rust-notifications-0.1.4/src/mail/text.rs`.
 *
 * Paragraphs are blank-line separated, links become `text: url`, headings are underlined,
 * quotes are indented, and data tables become rows. Layout tables (`role="presentation"`)
 * are plain blocks. Entities decode once, at the end of parsing (`text.rs:8`).
 */

import { decodeEntities, startTag } from "../view/html.ts";

type Node = { kind: "text"; text: string } | { kind: "element"; element: Element };

interface Element {
  name: string;
  attributes: [string, string][];
  children: Node[];
}

const VOID = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
]);

const SKIPPED = new Set(["head", "script", "style", "template", "title", "noscript"]);

/** A second tag of the same name closes the open one (`text.rs:47`). */
const SELF_CLOSING_SIBLINGS = new Set(["p", "li", "tr", "td", "th", "option"]);

const BLOCKS = new Set([
  "address", "article", "aside", "body", "center", "dd", "div", "dl", "dt", "figcaption", "figure",
  "footer", "form", "header", "html", "main", "nav", "p", "section", "tbody", "td", "th",
]);

/** `text.rs:from_html`. */
export function fromHtml(html: string): string {
  const writer = new Writer();
  writer.children(parse(html));
  return writer.finish();
}

function parse(html: string): Node[] {
  const stack: Element[] = [{ name: "", attributes: [], children: [] }];
  const close = () => {
    const element = stack.pop();
    if (element === undefined || stack.length === 0) return;
    stack[stack.length - 1]!.children.push({ kind: "element", element });
  };

  let rest = html;
  while (rest !== "") {
    const start = rest.indexOf("<");
    if (start === -1) {
      pushText(stack, rest);
      break;
    }
    pushText(stack, rest.slice(0, start));
    rest = rest.slice(start);
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      rest = end === -1 ? "" : rest.slice(end + 3);
    } else if (rest.startsWith("<!") || rest.startsWith("<?")) {
      const end = rest.indexOf(">");
      rest = end === -1 ? "" : rest.slice(end + 1);
    } else if (rest.startsWith("</")) {
      const tag = rest.slice(2);
      const end = tag.indexOf(">");
      const name = (end === -1 ? tag : tag.slice(0, end)).trim().toLowerCase();
      rest = end === -1 ? "" : tag.slice(end + 1);
      const open = findLast(stack, (element) => element.name === name);
      if (open > 0) {
        while (stack.length > open) close();
      }
    } else if (rest.length > 1 && /[A-Za-z]/.test(rest[1]!)) {
      const read = startTag(rest.slice(1));
      rest = read.rest;
      if (SKIPPED.has(read.tag.name)) {
        if (!read.tag.selfClosed) rest = skipContents(rest, read.tag.name);
        continue;
      }
      const element: Element = { name: read.tag.name, attributes: read.tag.attributes, children: [] };
      const parent = stack[stack.length - 1];
      if (SELF_CLOSING_SIBLINGS.has(element.name) && parent?.name === element.name) close();
      if (read.tag.selfClosed || VOID.has(element.name)) {
        stack[stack.length - 1]!.children.push({ kind: "element", element });
      } else {
        stack.push(element);
      }
    } else {
      pushText(stack, "<");
      rest = rest.slice(1);
    }
  }
  while (stack.length > 1) close();
  return stack.pop()?.children ?? [];
}

function pushText(stack: Element[], text: string): void {
  if (text === "") return;
  stack[stack.length - 1]!.children.push({ kind: "text", text: decodeEntities(text) });
}

function skipContents(html: string, name: string): string {
  const closing = `</${name}`;
  const lower = html.toLowerCase();
  const start = lower.indexOf(closing);
  if (start === -1) return "";
  const end = html.indexOf(">", start);
  return end === -1 ? "" : html.slice(end + 1);
}

function attribute(element: Element, name: string): string | undefined {
  return element.attributes.find(([key]) => key === name)?.[1];
}

class Writer {
  blocks: string[] = [];
  line = "";

  children(nodes: Node[]): void {
    for (const node of nodes) {
      if (node.kind === "text") this.text(node.text);
      else this.element(node.element);
    }
  }

  /** Collapse whitespace the way HTML does (`text.rs:188`). */
  text(text: string): void {
    const words = text.split(/\s/u);
    words.forEach((word, index) => {
      if (index > 0 && this.line !== "" && !this.line.endsWith(" ") && !this.line.endsWith("\n")) this.line += " ";
      this.line += word;
    });
  }

  element(element: Element): void {
    const name = element.name;
    if (name === "br") {
      this.line += "\n";
      return;
    }
    if (name === "hr") {
      this.block("---");
      return;
    }
    if (name === "img") {
      const alt = attribute(element, "alt");
      if (alt !== undefined && alt.trim() !== "") this.text(alt);
      return;
    }
    if (name === "a") {
      this.link(element);
      return;
    }
    if (name === "h1" || name === "h2") {
      const title = inline(element.children);
      const rule = name === "h1" ? "=" : "-";
      this.block(`${title}\n${rule.repeat([...title].length)}`);
      return;
    }
    if (name === "h3" || name === "h4" || name === "h5" || name === "h6") {
      this.block(inline(element.children));
      return;
    }
    if (name === "blockquote") {
      for (const quoted of blocks(element.children)) this.block(indent(quoted, "    ", "    "));
      return;
    }
    if (name === "ul" || name === "ol") {
      this.list(element);
      return;
    }
    if (name === "li") {
      this.block(`- ${blocks(element.children).join("\n")}`);
      return;
    }
    if (name === "pre") {
      this.flush();
      const text = rawText(element.children).replace(/^\n+|\n+$/g, "");
      if (text !== "") this.blocks.push(text);
      return;
    }
    if (name === "table" && attribute(element, "role") !== "presentation") {
      this.table(element);
      return;
    }
    if (name === "table" || name === "tr" || name === "thead" || name === "tfoot") {
      this.flush();
      this.children(element.children);
      this.flush();
      return;
    }
    if (BLOCKS.has(name)) {
      this.flush();
      this.children(element.children);
      this.flush();
      return;
    }
    this.children(element.children);
  }

  link(element: Element): void {
    const text = inline(element.children);
    const href = (attribute(element, "href") ?? "").trim();
    const shown = href.startsWith("mailto:") ? href.slice("mailto:".length) : href;
    const linked = href !== "" && !href.startsWith("#") && !href.startsWith("javascript:");
    const written = !linked || text === shown ? text : text === "" ? shown : `${text}: ${shown}`;
    this.text(written);
  }

  list(element: Element): void {
    const ordered = element.name === "ol";
    const items = element.children.flatMap((node, index) => {
      if (node.kind !== "element" || node.element.name !== "li") return [];
      const marker = ordered ? `${indexOfLi(element, node.element)}. ` : "- ";
      const continuation = " ".repeat(marker.length);
      const item = indent(blocks(node.element.children).join("\n"), marker, continuation);
      return item.trim() === "" ? [] : [item];
    });
    if (items.length > 0) this.block(items.join("\n"));
  }

  table(element: Element): void {
    const rows: string[][] = [];
    collectRows(element.children, rows);
    const lines = rows.map((cells) => cells.join(" | ")).filter((line) => line.trim() !== "");
    if (lines.length > 0) this.block(lines.join("\n"));
  }

  block(text: string): void {
    this.flush();
    if (text.trim() !== "") this.blocks.push(text);
  }

  flush(): void {
    const text = this.line.split("\n").map((line) => line.trim()).join("\n").replace(/^\n+|\n+$/g, "");
    if (text !== "") this.blocks.push(text);
    this.line = "";
  }

  finish(): string {
    this.flush();
    return this.blocks.join("\n\n");
  }
}

function indexOfLi(list: Element, item: Element): number {
  let n = 0;
  for (const node of list.children) {
    if (node.kind === "element" && node.element.name === "li") {
      n += 1;
      if (node.element === item) return n;
    }
  }
  return n;
}

function blocks(nodes: Node[]): string[] {
  const writer = new Writer();
  writer.children(nodes);
  writer.flush();
  return writer.blocks;
}

function inline(nodes: Node[]): string {
  return blocks(nodes).join(" ").split(/\s+/u).filter((part) => part !== "").join(" ");
}

function rawText(nodes: Node[]): string {
  return nodes.map((node) => {
    if (node.kind === "text") return node.text;
    if (node.element.name === "br") return "\n";
    return rawText(node.element.children);
  }).join("");
}

function collectRows(nodes: Node[], rows: string[][]): void {
  for (const node of nodes) {
    if (node.kind !== "element") continue;
    const element = node.element;
    if (element.name === "tr") {
      rows.push(element.children.flatMap((cell) => {
        if (cell.kind !== "element" || (cell.element.name !== "td" && cell.element.name !== "th")) return [];
        return [inline(cell.element.children)];
      }));
    } else if (element.name === "thead" || element.name === "tbody" || element.name === "tfoot") {
      collectRows(element.children, rows);
    }
  }
}

function indent(block: string, first: string, rest: string): string {
  const lines = block === "" ? [""] : block.split("\n");
  return lines.map((line, index) => {
    const prefix = index === 0 ? first : rest;
    return line === "" ? prefix.trimEnd() : `${prefix}${line}`;
  }).join("\n");
}

function findLast(stack: Element[], match: (element: Element) => boolean): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (match(stack[i]!)) return i;
  }
  return -1;
}
