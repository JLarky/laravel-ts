/**
 * Port of the `#[cfg(test)]` tests inside `laravel-rust-http-0.1.4/src/validation/`:
 * `invalid_input.rs` (2), `messages.rs` (1) and `typed.rs` (8, of which five are ported; the three that test
 * Rust's type system or arbitrary-precision JSON are listed as skipped in `VALIDATION_PARITY.md`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  input, InvalidInput, InvalidInputError, invalid, Message, t, decodeStruct, decodeValue,
} from "../src/validation/index.ts";
import { defaultTemplate } from "../src/validation/messages.ts";
import { MAX_READINGS } from "../src/validation/types.ts";

// -- invalid_input.rs ----------------------------------------------------------------------

test("summaries_show_the_first_message_and_count_the_rest", () => {
  const errors = new InvalidInput();
  assert.equal(errors.toString(), "The given data was invalid.");
  errors.add("name", "The name field is required.");
  assert.equal(errors.toString(), "The name field is required.");
  errors.add("email", "The email field is required.");
  assert.equal(errors.toString(), "The name field is required. (and 1 more error)");
  errors.add("email", "The email must be valid.");
  assert.equal(errors.toString(), "The name field is required. (and 2 more errors)");
});

test("invalid_macro_accepts_computed_field_expressions", () => {
  const check = (index: number, key: string): InvalidInput => {
    try {
      invalid([
        ["email", "Taken."],
        [`members.${index}.user_id`, "Already a member."],
        [`items.${index}.qty`, ["Too few.", "Must be even."]],
        [key, "Reserved."],
        ["plain.key", "Invalid."],
      ]);
    } catch (error) {
      assert.ok(error instanceof InvalidInputError);
      return error.input;
    }
    throw new Error("invalid() returns");
  };
  const errors = check(2, "custom.path").errors();
  assert.deepEqual(errors.email, ["Taken."]);
  assert.deepEqual(errors["members.2.user_id"], ["Already a member."]);
  assert.deepEqual(errors["items.2.qty"], ["Too few.", "Must be even."]);
  assert.deepEqual(errors["custom.path"], ["Reserved."]);
  assert.deepEqual(errors["plain.key"], ["Invalid."]);
});

// -- messages.rs ---------------------------------------------------------------------------

test("default_templates_match_classic_for_every_builtin_and_equivalent_decoder_error", () => {
  const defaults = JSON.parse(
    readFileSync(new URL("./fixtures/validation/validation-default-messages.json", import.meta.url), "utf8"),
  ) as Record<string, string>;
  assert.ok(Object.keys(defaults).length > 50);
  for (const [rule, template] of Object.entries(defaults)) {
    assert.equal(defaultTemplate(rule), template, rule);
  }
  // A rule the table doesn't name falls back to the generic message.
  assert.equal(new Message("x").defaultMessage("a"), "x");
  assert.equal(Message.rule("nope").defaultMessage("last_name"), "The last name field is invalid.");
});

// -- typed.rs ------------------------------------------------------------------------------

const lines = (outcome: ReturnType<typeof decodeStruct>): Array<[string, string]> =>
  outcome.errors.map((error) => {
    const path = error.path.join(".");
    return [path, error.message.render(path, {}, undefined)];
  });

test("values_out_of_the_types_range_say_so", () => {
  const NewUser = input({ name: { type: t.string() }, age: { type: t.u8() } });
  assert.deepEqual(lines(decodeStruct(NewUser, { name: "Taylor", age: "300" })), [
    ["age", "The age field must be between 0 and 255."],
  ]);
});

test("variants_and_unknown_fields_have_laravels_messages", () => {
  const Filter = input({
    status: { type: t.enum(["active", "archived"]) },
    page: { type: t.u32() },
  }, { serde: { denyUnknownFields: true } });
  assert.deepEqual(lines(decodeStruct(Filter, { status: "deleted", page: "2", admin: "1" })), [
    ["status", "The selected status is invalid."],
    ["admin", "The admin field is prohibited."],
  ]);
});

test("reading_large_input_again_is_bounded", () => {
  // Rust reads the first failures of a huge list and stops: the first message is exact. Its
  // second-pass bound (`< 20`) is a property of serde's two-pass reading; this decoder reads once
  // and stops reporting at `MAX_READINGS` failed fields.
  const Line = input({ sku: { type: t.string() }, quantity: { type: t.u32() } });
  const list = [
    ...Array.from({ length: 10_000 }, () => ({ sku: "A", quantity: 1 })),
    ...Array.from({ length: 10 }, () => ({})),
  ];
  const outcome = decodeValue(t.vec(t.struct(Line)), list);
  const first = outcome.errors[0]!;
  assert.deepEqual([first.path.join("."), first.message.render(first.path.join("."), {}, undefined)],
    ["10000.sku", "The 10000.sku field is required."]);
  assert.ok(outcome.errors.length <= MAX_READINGS, `${outcome.errors.length} errors`);
});

test("a_value_that_fails_its_type_doesnt_hide_later_missing_fields", () => {
  const Event = input({
    starts_on: { type: t.date() },
    address: { type: t.ip() },
    seats: { type: t.nonZeroU32() },
    title: { type: t.string() },
    remember: { type: t.bool() },
  });
  assert.deepEqual(lines(decodeStruct(Event, { starts_on: "2024-13-01", address: "nowhere", seats: "0" })), [
    ["starts_on", "The starts on field is invalid."],
    ["address", "The address field is invalid."],
    ["seats", "The seats field is invalid."],
    ["title", "The title field is required."],
    ["remember", "The remember field is required."],
  ]);
});

test("input_the_type_never_reaches_doesnt_cost_a_reading_each", () => {
  const OrderLine = input({ name: { type: t.string() } });
  const BigOrder = input({ items: { type: t.vec(t.struct(OrderLine)) } });
  const raw: Record<string, unknown> = { items: Array.from({ length: MAX_READINGS }, () => ({})) };
  for (let key = 0; key < 100_000; key += 1) raw[String(key)] = 0;
  const started = performance.now();
  const outcome = decodeStruct(BigOrder, raw as never);
  assert.equal(outcome.errors.length, MAX_READINGS);
  assert.ok(performance.now() - started < 5_000, "each reading reads only the input it reaches");
});
