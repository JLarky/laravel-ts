/**
 * `laravel-rust-notifications-0.1.4/src/slack/message.rs`.
 */

import { blockToJson, type Block, type ContextElement, type Element, Image, Section } from "./blocks.ts";
import { checkMessageBlocks } from "./check.ts";
import type { IntoMarkdown } from "./text.ts";
import { intoMarkdown } from "./text.ts";

export class Message {
  #text: string;
  readonly #blocks: Block[] = [];
  readonly #options = new Map<string, unknown>();

  constructor(text: IntoMarkdown = "") {
    this.#text = intoMarkdown(text).asStr();
  }

  static new(text: IntoMarkdown): Message {
    return new Message(text);
  }

  text(): string {
    return this.#text;
  }

  block(block: Block): this;
  block(block: Record<string, unknown>): this;
  block(block: Block | Record<string, unknown>): this {
    if (typeof block === "object" && block !== null && "kind" in block) this.#blocks.push(block as Block);
    else this.#blocks.push({ kind: "json", value: block as Record<string, unknown> });
    return this;
  }

  header(text: string): this {
    return this.block({ kind: "header", text });
  }

  section(section: Section | IntoMarkdown): this {
    if (section instanceof Section) return this.block({ kind: "section", section });
    return this.block({ kind: "section", section: Section.new(section) });
  }

  divider(): this {
    return this.block({ kind: "divider" });
  }

  image(url: string, altText: string): this {
    return this.block({ kind: "image", image: Image.new(url, altText) });
  }

  context(elements: ContextElement[] | readonly ContextElement[]): this {
    return this.block({ kind: "context", elements: [...elements] });
  }

  actions(elements: Element[] | readonly Element[]): this {
    return this.block({ kind: "actions", elements: [...elements] });
  }

  thread(ts: string): this {
    this.#options.set("thread_ts", ts);
    return this;
  }

  replyBroadcast(): this {
    this.#options.set("reply_broadcast", true);
    return this;
  }

  builderUrl(): string {
    const blocks = this.#blocks.map(blockToJson);
    const preview = JSON.stringify({ blocks });
    const encoded = encodeURIComponent(preview).replace(/[!'()*]/g, (character) =>
      `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    return `https://app.slack.com/block-kit-builder#${encoded}`;
  }

  toJson(): Record<string, unknown> {
    const message: Record<string, unknown> = { text: this.#text };
    if (this.#blocks.length > 0) {
      message.blocks = this.#blocks.map(blockToJson);
    }
    for (const [key, value] of this.#options) message[key] = value;
    return message;
  }

  blocks(): readonly Block[] {
    return this.#blocks;
  }

  checked(): Record<string, unknown> {
    checkMessageBlocks(this);
    return this.toJson();
  }

  /**
   * Rebuild a message from {@link toJson} (`slack/message.rs` `Deserialize`).
   * Blocks come back as raw JSON, which is what a queued delivery posts.
   */
  static fromJson(value: Record<string, unknown>): Message {
    const text = typeof value.text === "string" ? value.text : "";
    const message = new Message("");
    message.#text = text;
    const blocks = Array.isArray(value.blocks) ? value.blocks : [];
    for (const block of blocks) {
      if (block !== null && typeof block === "object") message.block(block as Record<string, unknown>);
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === "text" || key === "blocks") continue;
      message.#options.set(key, item);
    }
    return message;
  }
}