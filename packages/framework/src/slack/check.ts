/**
 * `laravel-rust-notifications-0.1.4/src/slack/check.rs`.
 */

import { Encoded } from "./action.ts";
import { Button, Select, type Block } from "./blocks.ts";
import type { Message } from "./message.ts";

function thousands(number: number): string {
  return number.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

class Check {
  place = "the message";
  problems: string[] = [];

  fail(problem: string): void {
    this.problems.push(`${this.place}: ${problem}`);
  }

  length(what: string, text: string, most: number, advice = ""): void {
    const length = [...text].length;
    if (length > most) {
      this.fail(`${what} has ${thousands(length)} characters; Slack allows ${thousands(most)}${advice}`);
    }
  }

  count(what: string, count: number, least: number, most: number): void {
    if (count < least || count > most) {
      this.fail(`has ${count} ${what}; Slack allows ${least} to ${most}`);
    }
  }
}

export function checkMessageBlocks(message: Message): void {
  const check = new Check();
  if (message.text().length === 0) check.fail("has no text");
  const blocks = message.blocks();
  if (blocks.length > 50) check.fail(`has ${blocks.length} blocks; Slack allows 50`);
  for (let index = 0; index < blocks.length; index++) {
    checkBlock(check, index + 1, blocks[index]!);
  }
  if (check.problems.length > 0) {
    throw new Error(`the Slack message can't be sent: ${check.problems.join("; ")}`);
  }
}

function checkBlock(check: Check, number: number, block: Block): void {
  switch (block.kind) {
    case "header":
      check.place = `block ${number} (header)`;
      check.length("text", block.text, 150);
      return;
    case "section": {
      check.place = `block ${number} (section)`;
      const json = block.section.toJson() as Record<string, unknown>;
      const text = (json.text as { text?: string } | undefined)?.text;
      const fields = json.fields as { text: string }[] | undefined;
      if (!text && (!fields || fields.length === 0)) check.fail("needs text or fields");
      if (text) check.length("text", text, 3000);
      if (fields) {
        if (fields.length > 10) check.fail(`has ${fields.length} fields; Slack allows 10`);
        for (const field of fields) check.length("a field", field.text, 2000);
      }
      const accessory = json.accessory as Record<string, unknown> | undefined;
      if (accessory?.type === "button") checkButtonJson(check, accessory);
      return;
    }
    case "image":
      check.place = `block ${number} (image)`;
      check.length("the image URL", block.image.url, 3000);
      check.length("the alternative text", block.image.altText, 2000);
      if (block.image.title) check.length("the title", block.image.title, 2000);
      return;
    case "context":
      check.place = `block ${number} (context)`;
      check.count("elements", block.elements.length, 1, 10);
      return;
    case "actions":
      check.place = `block ${number} (actions)`;
      check.count("elements", block.elements.length, 1, 25);
      for (const element of block.elements) {
        if (element instanceof Button) checkButtonJson(check, element.toJson() as Record<string, unknown>);
        else if (element instanceof Select) {
          const json = element.toJson() as Record<string, unknown>;
          checkSelectJson(check, json);
        }
      }
      return;
    case "divider":
    case "json":
      return;
  }
}

function checkButtonJson(check: Check, json: Record<string, unknown>): void {
  const label = (json.text as { text?: string })?.text ?? "";
  check.length("a button's label", label, 75);
  if (typeof json.url === "string") check.length("a button's URL", json.url, 3000);
  if (typeof json.value === "string") {
    check.length("a button's action", json.value, 2000, ", so keep an action's fields to IDs");
  }
}

function checkSelectJson(check: Check, json: Record<string, unknown>): void {
  const placeholder = (json.placeholder as { text?: string } | undefined)?.text;
  if (placeholder) check.length("a menu's placeholder", placeholder, 150);
}