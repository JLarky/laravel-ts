/**
 * The HTTP-level tests of `laravel-rust-0.1.4/tests/validation.rs` and `validation_catalog.rs`
 * that depend on this port's feature set: a validated input type read from a request body, and
 * the `422` rendered through the error pipeline.
 *
 * Not ported here (they need a session, views or the Inertia layer, none of which this port
 * has): the redirect-back tests, `old()` input flashing, password scrubbing of old input,
 * `current_password`, and form-named error pages. `HTTP_PARITY.md` lists each.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Application, Routing, type AppConfig } from "../src/foundation/index.ts";
import { json } from "../src/http/index.ts";
import {
  input, invalid, t, valid, validateRequest, validateResult, ValidationError, type Type,
} from "../src/validation/index.ts";

const S = t.string();

const NewUser = input({
  name: { type: S, validate: "required, max_length(5)" },
  email: { type: S, validate: "required" },
  nickname: { type: t.option(S) },
}, { anyone: true });

const Address = input({
  city: { type: S, validate: "required" },
  country: { type: S },
}, { anyone: true });

const EditProfile = input({
  name: { type: t.sometimes(S), validate: "required, max_length(5)" },
  bio: { type: t.sometimes(t.option(S)), validate: "max_length(5)" },
  nickname: { type: t.sometimes(S) },
  age: { type: t.sometimes(t.u8()) },
}, { anyone: true });

const Item = input({ name: { type: S, validate: "required, max_length(2)" } });
const Nested = input({ items: { type: t.vec(t.struct(Item)) } }, { anyone: true });

const Signup = input({
  username: { type: S, validate: "required, ascii, alpha_dash, lowercase, min_length(3), max_length(20)" },
  terms: { type: t.bool(), validate: 'accepted, label = "terms of service"' },
  marketing: { type: t.bool(), validate: "declined" },
  delivery: { type: S, validate: 'one_of("ship", "pickup")' },
  address: { type: t.option(S), validate: 'required_unless(delivery, "pickup"), starts_with("Street ", "Road ")' },
  tags: {
    type: t.option(t.vec(S)),
    validate: 'present, each(bail, ascii.message("Tag :position must be ASCII."), alpha_num, min_length(2))',
  },
  admin: { type: t.option(t.json()), validate: "missing" },
}, { anyone: true });

const Shipment = input({
  mode: {
    type: S,
    serde: { rename: "delivery", alias: ["method"] },
    validate: 'label = "delivery method", one_of("ship", "pickup")',
  },
  insurance_code: { type: t.option(S), validate: "required_if_accepted(insured), digits_between(2, 4)" },
  insured: { type: t.option(t.bool()) },
  address: { type: t.option(S), validate: 'required_unless(mode, "pickup"), label = "shipping address"' },
  instructions: { type: t.option(S), validate: "present_with(mode)" },
  internal_note: { type: t.option(t.json()), validate: "missing_with(instructions)" },
  repeated_address: { type: t.option(S), validate: "same(address)" },
});
const Shipments = input({ shipments: { type: t.vec(t.struct(Shipment)), validate: [true] } }, { anyone: true });

const config: AppConfig = {
  env: "production", url: "http://localhost", debug: false, key: undefined, database: {}, host: "0.0.0.0", port: 8000,
};

function app() {
  const routing = new Routing()
    .api((route) => {
      route.post("/users", valid(NewUser, (user) => json(user)));
      route.get("/users", valid(NewUser, (user) => json(user)));
      route.post("/manual", async (_, request) => {
        await validateRequest(request, NewUser);
        return json({ ok: true });
      });
      route.post("/result", async (_, request) => {
        const result = await validateResult(request, NewUser);
        return json(result.ok ? { ok: true } : { kind: result.error.kind, message: result.error.message });
      });
      route.post("/login", () => invalid([
        ["email", "These credentials do not match our records."],
        ["password", ["The password is too common.", "The password appeared in a data breach."]],
        ["email", "Too many attempts."],
        ["remember.device", "Unknown device."],
      ]));
      route.post("/profile", valid(EditProfile, (profile) => {
        const fields = ["name", "bio", "nickname", "age"] as const;
        return json({
          missing: fields.filter((field) => profile[field] === undefined),
          name: profile.name ?? null,
          bio: profile.bio ?? null,
          nickname: profile.nickname ?? null,
          age: profile.age ?? null,
        });
      }));
      route.post("/addresses", valid(Address, (address) => json(address)));
      route.post("/items", valid(Nested, () => json({ ok: true })));
      route.post("/signup", valid(Signup, (signup) => json(signup)));
      route.post("/shipments", valid(Shipments, (shipments) => json(shipments)));
      route.post("/unauthorized", valid(input({ a: { type: S } }, { authorize: () => false }), () => json({})));
      route.post("/forbidden-by-default", valid(input({ a: { type: S } }), () => json({})));
    })
    .routes((route) => {
      route.post("/sessionless", valid(NewUser, (user) => json(user)));
    });
  return new Application(config, routing.build()).handle;
}

const handle = app();

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const isForm = Array.isArray(body);
  return handle(new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": isForm ? "application/x-www-form-urlencoded" : "application/json", ...headers },
    body: isForm ? new URLSearchParams(body as string[][]).toString() : JSON.stringify(body),
  }));
}

async function errorsOf(response: Response): Promise<unknown> {
  assert.equal(response.status, 422);
  return ((await response.json()) as { errors: unknown }).errors;
}

test("typed_input_normalizes_and_accepts_unicode_and_nullable_fields", async () => {
  const response = await post("/api/users", { name: " ééééé ", email: " hi ", nickname: " " });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { name: "ééééé", email: "hi", nickname: null });
});

test("valid_reads_only_the_body_and_ignores_query_parameters", async () => {
  const get = await handle(new Request("http://localhost/api/users?name=Alice&email=alice&nickname="));
  assert.equal(get.status, 422);
  assert.deepEqual(Object.keys((await get.json() as { errors: object }).errors), ["name", "email"]);
  const form = await post("/api/users?nickname=from_query", [["name", "Alice"], ["email", "alice"]]);
  assert.equal(form.status, 200);
  assert.deepEqual(await form.json(), { name: "Alice", email: "alice", nickname: null });
});

test("rules_and_decoding_errors_are_reported_together", async () => {
  const response = await post("/api/users", { name: "longer", email: 123, nickname: [] });
  assert.equal(response.status, 422);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), {
    message: "The name field must not be greater than 5 characters. (and 2 more errors)",
    errors: {
      name: ["The name field must not be greater than 5 characters."],
      email: ["The email field must be a string."],
      nickname: ["The nickname field must be a string."],
    },
  });
});

test("blank_and_null_strings_without_rules_are_required", async () => {
  const required = { country: ["The country field is required."] };
  assert.deepEqual(await errorsOf(await post("/api/addresses", [["city", "Paris"], ["country", ""]])), required);
  assert.deepEqual(await errorsOf(await post("/api/addresses", { city: "Paris", country: null })), required);
  assert.deepEqual(await errorsOf(await post("/api/addresses", { city: "Paris", country: 33 })),
    { country: ["The country field must be a string."] });
});

test("sometimes_fields_check_only_what_the_request_sends", async () => {
  const profile = async (body: unknown) => (await post("/api/profile", body)).json();
  assert.deepEqual(await profile({}), {
    missing: ["name", "bio", "nickname", "age"], name: null, bio: null, nickname: null, age: null,
  });
  assert.deepEqual(await profile({ bio: null }), {
    missing: ["name", "nickname", "age"], name: null, bio: null, nickname: null, age: null,
  });
  assert.deepEqual(await profile([["name", "Ann"], ["bio", ""], ["nickname", "Tay"], ["age", "40"]]), {
    missing: [], name: "Ann", bio: null, nickname: "Tay", age: 40,
  });
  assert.deepEqual(
    await errorsOf(await post("/api/profile", [["name", ""], ["bio", "too long"], ["nickname", ""], ["age", "forty"]])),
    {
      name: ["The name field is required."],
      bio: ["The bio field must not be greater than 5 characters."],
      nickname: ["The nickname field is required."],
      age: ["The age field must be an integer."],
    },
  );
  assert.deepEqual(await errorsOf(await post("/api/profile", { name: null, nickname: null })), {
    name: ["The name field is required."],
    nickname: ["The nickname field is required."],
  });
});

test("nul_bytes_that_skip_rules_as_blank_dont_reach_the_handler", async () => {
  const response = await post("/api/profile", { bio: "\0\0\0\0\0\0 \0" });
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { bio: unknown }).bio, null);
});

test("invalid_input_from_a_handler_is_a_422_like_validation_is", async () => {
  const response = await post("/api/login", { email: "taylor@laravel.com", password: "secret" });
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), {
    message: "These credentials do not match our records. (and 4 more errors)",
    errors: {
      email: ["These credentials do not match our records.", "Too many attempts."],
      password: ["The password is too common.", "The password appeared in a data breach."],
      "remember.device": ["Unknown device."],
    },
  });
  assert.equal((await post("/api/manual", { name: "longer" })).status, 422);
});

test("browser_forms_without_a_session_receive_the_error_page", async () => {
  const response = await post("/sessionless", [["name", "longer"]]);
  assert.equal(response.status, 422);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await response.text(), /Unprocessable Content/);
  // A request that asks for JSON gets the JSON shape on a route outside the API group too.
  const asJson = await post("/sessionless", [["name", "longer"]], { accept: "application/json" });
  assert.equal(asJson.status, 422);
  assert.deepEqual((await asJson.json() as { errors: object }).errors, {
    name: ["The name field must not be greater than 5 characters."],
    email: ["The email field is required."],
  });
});

test("dotted_rule_and_decoding_paths_share_one_report", async () => {
  const response = await post("/api/items", { items: [{ name: "long" }, {}] });
  assert.deepEqual(await errorsOf(response), {
    "items.0.name": ["The items.0.name field must not be greater than 2 characters."],
    "items.1.name": ["The items.1.name field is required."],
  });
});

test("validate_method_propagates_to_422_response_in_a_handler_and_can_be_matched", async () => {
  const response = await post("/api/result", { name: "longer" });
  assert.deepEqual(await response.json(), {
    kind: "invalid",
    message: "The name field must not be greater than 5 characters. (and 1 more error)",
  });
});

test("authorize_runs_first_and_a_false_is_a_403", async () => {
  const response = await post("/api/unauthorized", { a: "x" });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { message: "This action is unauthorized." });
});

test("an_input_that_doesnt_say_who_may_submit_it_is_refused", async () => {
  const response = await post("/api/forbidden-by-default", { a: "x" });
  assert.equal(response.status, 500);
});

test("signup_rules_validate_json_and_form_input", async () => {
  const ok = await post("/api/signup", {
    username: "taylor", terms: true, marketing: false, delivery: "ship", address: "Street 1", tags: ["rust"],
  });
  assert.equal(ok.status, 200, await ok.clone().text());
  const form = await post("/api/signup", [
    ["username", "taylor"], ["terms", "on"], ["marketing", "off"], ["delivery", "pickup"], ["tags[7]", "rust"],
  ]);
  assert.equal(form.status, 200, await form.clone().text());
  const body = await form.json() as Record<string, unknown>;
  assert.equal(body.terms, true);
  assert.equal(body.marketing, false);
  assert.deepEqual(body.tags, ["rust"]);

  const bad = await post("/api/signup", {
    username: "ab", terms: false, marketing: true, delivery: "ship", tags: { "7": "é", "2": "a" }, admin: null,
  });
  assert.equal(bad.status, 422);
  const errors = (await bad.json() as { errors: Record<string, string[]> }).errors;
  // The Rust assertion is an unordered JSON object comparison; an object with integer-like keys
  // orders them first in JavaScript, so compare the entries, not their order.
  assert.deepEqual(new Map(Object.entries(errors)), new Map(Object.entries({
    username: ["The username field must be at least 3 characters."],
    terms: ["The terms of service field must be accepted."],
    marketing: ["The marketing field must be declined."],
    address: ["The address field is required unless delivery is in pickup."],
    "tags.7": ["Tag 8 must be ASCII."],
    "tags.2": ["The tags.2 field must be at least 2 characters."],
    admin: ["The admin field must be missing."],
  })));
});

test("references_resolve_aliases_in_each_sparse_entry_and_use_labels", async () => {
  const response = await post("/api/shipments", {
    shipments: {
      "7": { method: "ship", insured: true, instructions: null, internal_note: null },
      "2": { delivery: "pickup", instructions: null },
      "9": { delivery: "ship", address: "here", instructions: "call", repeated_address: "elsewhere" },
    },
  });
  assert.equal(response.status, 422);
  const errors = (await response.json() as { errors: Record<string, string[]> }).errors;
  assert.deepEqual(new Map(Object.entries(errors)), new Map(Object.entries({
    "shipments.7.insurance_code": ["The shipments.7.insurance_code field is required when shipments.7.insured is accepted."],
    "shipments.7.address": ["The shipping address field is required unless delivery method is in pickup."],
    "shipments.7.internal_note": ["The shipments.7.internal_note field must be missing when shipments.7.instructions is present."],
    "shipments.9.repeated_address": ["The shipments.9.repeated_address field must match shipping address."],
  })));
});

test("validate_method_checks_structs_directly_without_a_request", async () => {
  const Post = input({ title: { type: S, validate: "required, max_length(255)" }, body: { type: S, validate: "required" } });
  await assert.rejects(Post.validate({ title: "x" }), (error: unknown) => {
    assert.ok(error instanceof ValidationError && error.kind === "invalid");
    assert.deepEqual(error.invalidInput!.errors(), { body: ["The body field is required."] });
    return true;
  });
  assert.deepEqual(await Post.validate({ title: "x", body: "y" }), { title: "x", body: "y" });
});

export type { Type };
