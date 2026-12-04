/**
 * `laravel-rust-notifications-0.1.4/src/slack/blocks.rs`.
 */

import { actionId, Encoded } from "./action.ts";
import type { IntoMarkdown } from "./text.ts";
import { intoMarkdown } from "./text.ts";

type Json = Record<string, unknown> | unknown[] | string | number | boolean | null;

function plain(text: string): Json {
  return { type: "plain_text", text };
}

function mrkdwn(text: string): Json {
  return { type: "mrkdwn", text };
}

export class Confirm {
  #title: string;
  #text: string;
  #confirm: string;
  #deny: string;

  constructor(text: string) {
    this.#title = "Are you sure?";
    this.#text = text;
    this.#confirm = "Confirm";
    this.#deny = "Cancel";
  }

  withTitle(title: string): this {
    this.#title = title;
    return this;
  }

  withConfirm(label: string): this {
    this.#confirm = label;
    return this;
  }

  withDeny(label: string): this {
    this.#deny = label;
    return this;
  }

  toJson(): Json {
    return {
      title: plain(this.#title),
      text: plain(this.#text),
      confirm: plain(this.#confirm),
      deny: plain(this.#deny),
    };
  }
}

type ButtonTarget = { kind: "link"; url: string } | { kind: "action"; encoded: Encoded };

export class Button {
  readonly label: string;
  readonly #target: ButtonTarget;
  #style?: "primary" | "danger";
  #confirm?: Confirm;

  private constructor(label: string, target: ButtonTarget) {
    this.label = label;
    this.#target = target;
  }

  static link(label: string, url: string): Button {
    return new Button(label, { kind: "link", url });
  }

  static action<T>(label: string, actionName: string, action: T): Button {
    return new Button(label, { kind: "action", encoded: Encoded.fromAction(actionName, action) });
  }

  primary(): this {
    this.#style = "primary";
    return this;
  }

  danger(): this {
    this.#style = "danger";
    return this;
  }

  confirm(confirm: string | Confirm): this {
    this.#confirm = typeof confirm === "string" ? new Confirm(confirm) : confirm;
    return this;
  }

  toJson(): Json {
    const button: Record<string, Json> = {
      type: "button",
      text: plain(this.label),
    };
    if (this.#target.kind === "link") {
      button.url = this.#target.url;
    } else {
      const encoded = this.#target.encoded;
      button.action_id = actionId(encoded.name, "button", encoded.json);
      button.value = encoded.json;
    }
    if (this.#style) button.style = this.#style;
    if (this.#confirm) button.confirm = this.#confirm.toJson();
    return button;
  }
}

export class Image {
  readonly url: string;
  readonly altText: string;
  readonly title?: string;

  constructor(url: string, altText: string, title?: string) {
    this.url = url;
    this.altText = altText;
    this.title = title;
  }

  static new(url: string, altText: string): Image {
    return new Image(url, altText);
  }

  withTitle(title: string): Image {
    return new Image(this.url, this.altText, title);
  }

  toJson(): Json {
    return { type: "image", image_url: this.url, alt_text: this.altText };
  }
}

export class Section {
  #text?: string;
  #fields: string[] = [];
  #accessory?: Button | Image;

  static new(text: IntoMarkdown): Section {
    const section = new Section();
    section.#text = intoMarkdown(text).asStr();
    return section;
  }

  field(label: IntoMarkdown, value: IntoMarkdown): this {
    const field = `*${intoMarkdown(label).asStr()}*\n${intoMarkdown(value).asStr()}`;
    this.#fields.push(field);
    return this;
  }

  accessory(element: Button | Image): this {
    this.#accessory = element;
    return this;
  }

  toJson(): Json {
    const section: Record<string, Json> = { type: "section" };
    if (this.#text !== undefined) section.text = mrkdwn(this.#text);
    if (this.#fields.length > 0) section.fields = this.#fields.map((field) => mrkdwn(field));
    if (this.#accessory instanceof Button) section.accessory = this.#accessory.toJson();
    else if (this.#accessory instanceof Image) section.accessory = this.#accessory.toJson();
    return section;
  }
}

export class Select<T> {
  readonly #placeholder: string;
  readonly #name: string;
  readonly #options: { label: string; encoded: Encoded }[] = [];

  constructor(placeholder: string, actionName: string) {
    this.#placeholder = placeholder;
    this.#name = actionName;
  }

  option(label: string, action: T): this {
    this.#options.push({ label, encoded: Encoded.fromAction(this.#name, action) });
    return this;
  }

  toJson(): Json {
    const values = this.#options.map((option) => option.encoded.json).join("\n");
    return {
      type: "static_select",
      action_id: actionId(this.#name, "static_select", values),
      placeholder: plain(this.#placeholder),
      options: this.#options.map((option) => ({
        text: plain(option.label),
        value: option.encoded.json,
      })),
    };
  }
}

export class UsersSelect {
  readonly #placeholder: string;
  readonly #encoded: Encoded;

  constructor(placeholder: string, actionName: string, action: unknown) {
    this.#placeholder = placeholder;
    this.#encoded = Encoded.fromAction(actionName, action);
  }

  toJson(): Json {
    return {
      type: "users_select",
      action_id: `${this.#encoded.name}#${this.#encoded.json}`,
      placeholder: plain(this.#placeholder),
    };
  }
}

export type Element = Button | Select<unknown> | UsersSelect | Image;
export type ContextElement = IntoMarkdown | Image;

export type Block =
  | { kind: "header"; text: string }
  | { kind: "section"; section: Section }
  | { kind: "divider" }
  | { kind: "image"; image: Image }
  | { kind: "context"; elements: ContextElement[] }
  | { kind: "actions"; elements: Element[] }
  | { kind: "json"; value: Record<string, unknown> };

export function blockToJson(block: Block): Json {
  switch (block.kind) {
    case "header":
      return { type: "header", text: plain(block.text) };
    case "section":
      return block.section.toJson();
    case "divider":
      return { type: "divider" };
    case "image": {
      const image = block.image;
      const json = image.toJson() as Record<string, Json>;
      if (image.title) json.title = plain(image.title);
      return json;
    }
    case "context":
      return {
        type: "context",
        elements: block.elements.map((element) =>
          element instanceof Image ? element.toJson() : mrkdwn(intoMarkdown(element).asStr()),
        ),
      };
    case "actions":
      return {
        type: "actions",
        elements: block.elements.map((element) => element.toJson()),
      };
    case "json":
      return block.value;
  }
}