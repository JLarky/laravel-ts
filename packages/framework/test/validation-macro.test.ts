/**
 * Port of the 18 inline `#[test]`s in `laravel-rust-validation-macros-0.1.4/src/validation/tests.rs`.
 *
 * Those tests run the derive's `expand` on a token stream and assert on the tokens it emits or
 * on the compile error it returns. Here the same declarations are written as `input()`
 * declarations (`#[validate(..)]` bodies are strings) and `expand` is the TypeScript expansion:
 * a valid declaration expands, and an invalid one throws a `DeclarationError` with the macro's
 * message, byte for byte. Where the Rust test asserts on emitted tokens, the port asserts on the
 * rules those tokens would build, or runs them against input.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  DeclarationError, expand, expandQuery, input, Rule, t, ValidationError,
  type FieldInput, type InputOptions, type Type, type ValidationRule,
} from "../src/validation/index.ts";

const S = t.string();
const item = input({}, { anyone: true });
const Item = t.struct(item);

function err(fields: Record<string, FieldInput>, options?: InputOptions): string | undefined {
  try {
    expand(fields, options);
    return undefined;
  } catch (error) {
    assert.ok(error instanceof DeclarationError, `not a DeclarationError: ${String(error)}`);
    return error.message;
  }
}

/** `struct Input { #attribute value: ty }`: the error of a one-field struct. */
function fieldErr(decl: FieldInput, type: Type | undefined = S): string | undefined {
  const base = typeof decl === "object" && decl !== null && !Array.isArray(decl) && !(decl instanceof Rule)
    && !("validate" in decl && typeof (decl as { validate: unknown }).validate === "function" && !("type" in decl))
    ? (decl as { type?: Type; validate?: unknown; serde?: unknown; transform?: unknown })
    : { validate: decl };
  return err({ value: { type, ...base } as FieldInput });
}

function definitionRules(expansion: ReturnType<typeof expand>, name: string) {
  return expansion.rules.entries().get(name)!;
}

const slug: ValidationRule = {
  validate(field) {
    return typeof field.value === "string" && /^[a-z-]+$/.test(field.value)
      ? undefined
      : field.reject("The :attribute field must be a slug.");
  },
};

test("custom_rules_are_paths_and_expressions_including_names_starting_with_builtins", async () => {
  // A custom rule is a value, so there are no paths to mistake for built-ins (`list::Custom`).
  const expansion = expand({
    name: {
      type: S,
      validate: [
        Rule.custom(slug),
        Rule.custom(slug).message("Use a slug."),
        Rule.custom(slug).message("Too long."),
        Rule.custom({ validate: () => undefined, implicit: true }),
        slug,
      ],
    },
  });
  assert.equal(definitionRules(expansion, "name").rules.length, 6, "five custom rules, plus the string type check");
  // The names the Rust test lists are not rule names in TypeScript; naming one in the
  // attribute text is an error that points at the value form.
  for (const name of ["ascii::Identifier", "rules::slug", "list::Custom", "contains::Custom", "Slug::new().max_length(5)"]) {
    assert.match(err({ name: { type: S, validate: name } }) ?? "", /custom rules are values in TypeScript|doesn't exist/, name);
  }
  // The custom rule runs, with its message override.
  const Article = input({ slug: { type: S, validate: [Rule.custom(slug).message("Use a slug.")] } }, { anyone: true });
  await assert.rejects(Article.validate({ slug: "NOT OK" }), (error: unknown) => {
    assert.ok(error instanceof ValidationError);
    assert.deepEqual(error.invalidInput!.errors().slug, ["Use a slug."]);
    return true;
  });
});

test("inline_messages_and_each_chained_settings_expand_cleanly", async () => {
  const Address = input({ city: { type: S, validate: "required" } }, { anyone: true });
  const Post = input({
    title: {
      type: S,
      validate: [
        'required.message("Please enter your :attribute."), max_length(255).message("At most :max chars."), label = "article title", invalid = "Send text."',
      ],
    },
    tags: {
      type: t.vec(S),
      validate: [
        'max_items(10).message("Choose at most :max tags."), distinct.message("Choose a different name for each tag."), '
        + 'each(required.message("Tag #:position can\'t be blank."), max_length(50).message(":Attribute #:position must be at most :max characters.")).label("tag").invalid("Send text for each tag.")',
      ],
    },
    scores: { type: t.vec(t.u32()), validate: 'each().label("score").invalid("Enter a whole number.")' },
    addresses: { type: t.vec(t.struct(Address)), validate: 'each.label("address").invalid("Send an address.")' },
  }, { anyone: true });

  const run = async (body: Record<string, unknown>) => {
    try {
      await Post.validate({ title: "ok", tags: [], scores: [], addresses: [], ...body } as never);
      return {};
    } catch (error) {
      assert.ok(error instanceof ValidationError);
      return error.invalidInput!.errors();
    }
  };
  assert.deepEqual(await run({ title: undefined }), { title: ["Please enter your article title."] });
  assert.deepEqual(await run({ title: "x".repeat(256) }), { title: ["At most 255 chars."] });
  assert.deepEqual(await run({ title: 5 }), { title: ["Send text."] });
  assert.deepEqual(await run({ tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }), { tags: ["Choose at most 10 tags."] });
  assert.deepEqual(await run({ tags: ["a", "a"] }), { tags: ["Choose a different name for each tag."] });
  assert.deepEqual(await run({ tags: ["a", "", "x".repeat(51)] }), {
    "tags.1": ["Tag #2 can't be blank."],
    "tags.2": ["Tag #3 must be at most 50 characters."],
  });
  assert.deepEqual(await run({ tags: [7] }), { "tags.0": ["Send text for each tag."] });
  assert.deepEqual(await run({ scores: [1, "x"] }), { "scores.1": ["Enter a whole number."] });
  assert.deepEqual(await run({ addresses: ["nope"] }), { "addresses.0": ["Send an address."] });
});

test("database_rules_bind_the_field_type_and_default_to_the_rust_field_name", () => {
  const expansion = expand({
    email_address: { type: t.option(S), validate: 'unique("users", ignore = user).message("Already taken.")' },
    name: { type: S, validate: 'unique("teams", "name", ignore = route::<Team>("team"))' },
    handle: { type: S, validate: 'unique("users", "handle", ignore = user("uuid"))' },
    tag_ids: { type: t.vec(t.option(t.i64())), validate: 'each(exists("app.tags", "id"))' },
    team_id: { type: t.i64(), validate: 'exists("teams", "id", filter = col("archived_at").is_null())' },
    member_email: { type: S, validate: 'unique("members", "email", filter = col("active"), ignore = user)' },
  }, { serde: { renameAll: "camelCase" } });
  const lookup = (field: string, each = false) => {
    const def = definitionRules(expansion, field);
    const rules = each ? def.eachRules! : def.rules;
    const database = rules.find((rule) => rule.kind.t === "database");
    assert.ok(database, field);
    return { rule: database, lookup: (database.kind as { rule: { lookup: Record<string, unknown> } }).rule.lookup };
  };
  let found = lookup("emailAddress");
  assert.equal(found.lookup.kind, "unique");
  assert.equal(found.lookup.table, "users");
  assert.equal(found.lookup.column, "email_address");
  assert.equal((found.lookup.type as Type).k, "string");
  assert.deepEqual(found.lookup.ignore, { user: true });
  assert.equal(found.rule.messageText, "Already taken.");

  found = lookup("name");
  assert.deepEqual([found.lookup.table, found.lookup.column], ["teams", "name"]);
  assert.deepEqual(found.lookup.ignore, { route: "team", model: "Team" });

  found = lookup("tagIds", true);
  assert.deepEqual([found.lookup.kind, found.lookup.table, found.lookup.column], ["exists", "app.tags", "id"]);
  assert.equal((found.lookup.type as Type).k, "int");

  found = lookup("handle");
  assert.deepEqual(found.lookup.ignore, { user: true, column: "uuid" });

  found = lookup("teamId");
  assert.deepEqual([found.lookup.kind, found.lookup.table, found.lookup.column], ["exists", "teams", "id"]);
  assert.equal(found.lookup.filter, 'col("archived_at").is_null()');

  found = lookup("memberEmail");
  assert.deepEqual(found.lookup.ignore, { user: true });
  assert.equal(found.lookup.filter, 'col("active")');
});

test("database_rules_take_a_typed_column", () => {
  const error = err({ name: { type: S, validate: 'unique(Team::name, "name")' } });
  assert.ok(error?.startsWith("expected `unique(Model::column)`"), error);
  // The typed column alone is the valid spelling.
  assert.equal(err({ name: { type: S, validate: "unique(Team::name)" } }), undefined);
});

test("a_database_filter_route_needs_the_model_type", () => {
  for (const filter of ['col("project_id").eq(route("project"))', 'col("project_id").eq(route::<Project>(parameter))']) {
    assert.equal(
      err({ label_id: { type: t.i64(), validate: `exists("labels", "id", filter = ${filter})` } }),
      "name the model that the route parameter binds, as in `route::<Project>(\"project\")`, which is the model's key",
      filter,
    );
  }
  assert.equal(
    err({ label_id: { type: t.i64(), validate: 'exists("labels", "id", filter = col("project_id").eq(route::<Project>("project")))' } }),
    undefined,
  );
});

test("database_rules_need_a_column_name_the_database_accepts", () => {
  assert.equal(
    err({ café: { type: S, validate: 'unique("cafes")' } }),
    "`café` isn't a column name; name the column, as in `unique(\"table\", \"column\")`",
  );
  assert.equal(err({ café: { type: S, validate: 'unique("cafes", "name")' } }), undefined,
    "an explicit column doesn't need the field's name");
});

test("database_rules_on_a_list_or_map_point_to_each", () => {
  for (const [validate, type, expected] of [
    ['exists("tags", "id")', t.vec(t.i64()), "`exists` checks one value; check each entry of a list or map with `each(exists(..))`"],
    ['required, unique("tags", "name")', t.option(t.vec(S)), "`unique` checks one value; check each entry of a list or map with `each(unique(..))`"],
    ['exists("tags", "id")', t.map(t.i64()), "`exists` checks one value; check each entry of a list or map with `each(exists(..))`"],
  ] as const) {
    assert.equal(err({ value: { type, validate } }), expected);
  }
});

test("serialize_only_renames_keep_the_deserialize_name", () => {
  // Serde's `serialize = ..` renames have no TypeScript counterpart (there is no serialization
  // side); the declaration names only the deserialize name, which is what the Rust test checks.
  const expansion = expand({
    email: { type: S, validate: "required", serde: { rename: "mail" } },
    first_name: { type: S, validate: "required" },
  }, { serde: { renameAll: "camelCase" } });
  assert.deepEqual(expansion.fields.map((field) => field.name), ["mail", "firstName"]);
  assert.deepEqual(expansion.rules.names, ["mail", "firstName"]);
});

test("misuse_names_the_expected_syntax_or_the_intended_rule", () => {
  const unique = "expected `unique(Model::column)`, `unique(\"table\")`, or `unique(\"table\", \"column\")`, and optionally `ignore = user`, `ignore = user(\"column\")`, `ignore = route::<Model>(\"parameter\")`, or `filter = col(\"active\").eq(true)`";
  const exists = "expected `exists(Model::column)`, `exists(\"table\")`, or `exists(\"table\", \"column\")`, and optionally `filter = col(\"active\").eq(true)`";
  const structSetting = (name: string) => `\`${name}\` configures the struct, so it belongs in \`#[validate(..)]\` above the struct`;
  const cases: Array<[string, string]> = [
    ["requird", "validation rule `requird` doesn't exist; did you mean `required`?"],
    ['requird.message("No.")', "validation rule `requird` doesn't exist; did you mean `required`?"],
    ["emial", "validation rule `emial` doesn't exist; did you mean `email`?"],
    ["max_lenght", "validation rule `max_lenght` doesn't exist; did you mean `max_length`?"],
    ["min", "validation rule `min` doesn't exist; use `min_length`, `min_items` or `min_value`"],
    ["length = 40", "validation rule `length` doesn't exist"],
    ["max_lenght = 40", "validation rule `max_lenght` doesn't exist; did you mean `max_length`?"],
    ['size = "large"', "validation rule `size` doesn't exist"],
    ["slug = Slug", "custom rules don't take a name; attach `.message(\"...\")` directly to the rule"],
    ['in("a")', "validation rule `in` doesn't exist; use `one_of`"],
    ["nullable", "validation rule `nullable` doesn't exist; declare the field as `Option<T>`"],
    ["sometimes", "validation rule `sometimes` doesn't exist; declare the field as `Sometimes<T>`"],
    ["unique", unique],
    ['exists("users", ignore = user)', exists],
    ['exists("users", filter = col("a"), filter = col("b"))', exists],
    ['unique("users; DROP TABLE users")', "expected a table or column name, optionally qualified, such as `users` or `app.users`"],
    ['unique("users", ignore = request)', "expected `user` or `route::<Model>(\"parameter\")`"],
    ['unique("teams", ignore = route("team"))', "name the model that the route parameter binds, as in `route::<Team>(\"team\")`"],
    ['unique("users", ignore = user(""))', "expected a table or column name, optionally qualified, such as `users` or `app.users`"],
    ['unique("users", 5)', unique],
    ["foo", "validation rule `foo` doesn't exist"],
    ["Slug::RULE = 3", "custom rules must be Rust expressions, such as `Slug::new()`"],
    ["max_length", "expected `max_length(10)`"],
    ['max_length("10")', "expected `max_length(10)`"],
    ["max_length = 10", "expected `max_length(10)`"],
    ["required_if(value)", "expected `required_if(other_field, value)`"],
    ['required_if("value", "ship")', "name the field without quotes, as in `country` or `shipping.country`"],
    ["same(a, b)", "expected `same(other_field)`"],
    ['one_of = "a"', "expected `one_of(\"value\", ...)`"],
    ["between(1)", "expected `between(1, 10)`"],
    ["digits_between(2)", "expected `digits_between(2, 4)`"],
    ["decimal(1, 2, 3)", "expected `decimal(2)` or `decimal(2, 4)`"],
    ['email("dns")', "`email` takes no arguments"],
    ["uuid = 7", "expected `uuid` or `uuid(7)`"],
    ['url = "https"', "expected `url` or `url(\"https\", ...)`"],
    ["regex", "expected `regex(r\"...\")`"],
    ['regex = "a"', "expected `regex(r\"...\")`"],
    ["nested(Address)", "`nested` takes no arguments"],
    ['each = "a"', "expected `each` or `each(rule, ...)`"],
    ['label("x")', "expected `label = \"...\"`"],
    ["label = 3", "expected `label = \"...\"`"],
    ['invalid("x")', "expected `invalid = \"...\"`"],
    ["invalid = 3", "expected `invalid = \"...\"`"],
    ['messages(required = "a")', "attach `.message(\"...\")` to each rule, or use `invalid = \"...\"` for type errors"],
    ['bail.message("a")', "`bail` doesn't fail with a message"],
    ["required.message(3)", "expected `.message(\"...\")`"],
    ['required.label("x")', "expected `.message(\"...\")`"],
    ['required.message("a").message("b")', "duplicate validation message"],
    ['Slug.message("a").message("b")', "duplicate validation message"],
    ['form = "login"', structSetting("form")],
    ["required, anyone", structSetting("anyone")],
    ["authorize(PostPolicy::update)", structSetting("authorize")],
  ];
  for (const [attribute, expected] of cases) {
    assert.equal(fieldErr(attribute), expected, attribute);
  }
});

test("struct_level_misuse_names_the_struct_settings", () => {
  for (const [attribute, expected] of [
    ["anyon", "unknown struct setting `anyon`; did you mean `anyone`?"],
    ['forms = "login"', "unknown struct setting `forms`; did you mean `form`?"],
    ["authorise(PostPolicy::update)", "unknown struct setting `authorise`; did you mean `authorize`?"],
    ["trusted", "unknown struct setting `trusted`; the struct takes `form = \"...\"`, `anyone`, `authenticated`, or `authorize(...)`"],
    ["required", "validation rules belong on input fields"],
    ["nested", "validation rules belong on input fields"],
    ["Slug", "validation rules belong on input fields"],
  ] as const) {
    assert.equal(err({ value: { type: S } }, { validate: attribute }), expected, attribute);
  }
  // The settings that are valid expand.
  assert.equal(err({ value: { type: S } }, { validate: 'form = "login", anyone' }), undefined);
  assert.equal(expand({ value: { type: S } }, { validate: 'form = "login", anyone' }).form, "login");
});

test("query_input_marks_fields_with_fallbacks_lenient_and_rejects_form_settings", () => {
  const fields = {
    status: { type: t.option(t.enum(["active"])) },
    assignee: { type: t.sometimes(t.option(t.i64())) },
    max_price: { type: t.u32(), serde: { default: true } },
    page_size: { type: t.u32(), serde: { skip: true } },
    code: { type: S },
  };
  assert.deepEqual(expandQuery(fields, { serde: { renameAll: "camelCase" } }), {
    lenient: ["status", "assignee", "maxPrice"],
  });
  assert.deepEqual(expandQuery({ labels: { type: t.vec(t.i64()) } }, { serde: { default: true } }), { lenient: "all" });
  for (const attr of ["anyone", 'form = "search"']) {
    assert.throws(
      () => expandQuery({ q: { type: t.option(S) } }, { validate: attr }),
      { message: "query structs don't use form authorization or form names" },
      attr,
    );
  }
});

test("date_formats_are_checked_at_compile_time_and_date_references_use_field_paths", () => {
  assert.equal(err({
    zone: { type: S, validate: "timezone" },
    starts_at: { type: S },
    ends_at: { type: S, validate: "date_equals(starts_at)" },
    text: { type: S, validate: 'date_format("%d/%m/%Y", "%Y-%m-%dT%H:%M", "%H:%M",).message("Use :format.")' },
    values: { type: t.vec(S), validate: 'each(timezone, date_equals(ends_at), date_format("%F"))' },
  }), undefined);
  for (const attribute of [
    "date_format()", 'date_format("%")', 'date_format("%K")', 'date_format("%Y-%m")', 'date_format("%m %H")',
    'date_format("%M")', 'date_format("literal")', 'date_format("%Z")', 'date_format = "%F"',
    'date_equals("items.*.date")', 'date_equals("")', 'timezone("US")',
  ]) {
    assert.notEqual(fieldErr(attribute), undefined, attribute);
  }
});

test("collection_shape_rules_use_literal_keys_and_validate_declarations", () => {
  assert.equal(err({
    tags: { type: t.vec(S), validate: "list, each(required)" },
    preferences: {
      type: t.map(S),
      validate: 'allowed_keys("theme", "a.b", "*", "", "x,y").message("Unexpected :unexpected."), required_keys("theme").message("Missing keys.")',
    },
    groups: { type: t.vec(t.vec(S)), validate: 'each(list, required_keys("0"))' },
    name: { type: S, validate: [Rule.custom(slug)] },
  }), undefined);
  for (const attribute of [
    "list()", "list = true", "allowed_keys()", "required_keys()", "allowed_keys(0)", 'required_keys = "theme"',
    "each(required_keys())", "list, list",
  ]) {
    assert.notEqual(fieldErr(attribute, t.vec(S)), undefined, attribute);
  }
});

test("collection_membership_accepts_typed_values_and_rejects_empty_declarations", () => {
  assert.equal(err({
    roles: { type: t.vec(S), validate: 'contains("editor", "reviewer"), doesnt_contain("admin")' },
    values: { type: t.vec(t.json()), validate: "contains(1, -2, 1.0, true, serde_json::Value::Null,)" },
    groups: { type: t.vec(t.json()), validate: 'each(contains("a").message("Missing a."))' },
    name: { type: S, validate: [Rule.custom(slug)] },
  }), undefined);
  for (const attribute of [
    "contains()", "doesnt_contain()", "contains", 'doesnt_contain = "admin"', "each(contains())",
    'contains("a"), contains("b")',
  ]) {
    assert.notEqual(fieldErr(attribute, t.vec(S)), undefined, attribute);
  }
});

test("patterns_are_checked_at_compile_time", () => {
  assert.equal(err({
    id: { type: t.uuid(), validate: "uuid(7)" },
    code: { type: S, validate: [String.raw`regex(r"\A[A-Z]+\z").message("Bad code."), not_regex("ADMIN")`] },
    ids: { type: t.vec(S), validate: 'each(uuid(0), regex("a|b"), not_regex("x").message("Bad entry."))' },
  }), undefined);
  for (const attribute of [
    "uuid(9)", "uuid(-1)", 'uuid("7")', "regex", 'regex("[")', 'not_regex("(?=admin)")', String.raw`regex(r"(a)\1")`,
    "regex(PATTERN)", 'each(regex("["))',
  ]) {
    assert.notEqual(fieldErr(attribute), undefined, attribute);
  }
});

test("rejects_rules_it_cannot_apply_reliably", () => {
  const O = t.option(S);
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ type: t.bool(), validate: "accepted, accepted" }, "duplicate validation rule"],
    [{ type: O, validate: "present_with()" }, "expected `present_with(other_field, ...)`"],
    [{ type: O, validate: 'missing_if("items.*.name", "x")' }, "name the field without quotes, as in `country` or `shipping.country`"],
    [{ type: O, validate: "same(other, another)" }, "expected `same(other_field)`"],
    [{ type: t.u32(), validate: "gt(1)" }, "expected `gt(other_field)`"],
    [{ type: S, validate: 'date("Y-m-d")' }, "`date` takes no arguments"],
    [{ type: S, validate: 'datetime("rfc3339")' }, "`datetime` takes no arguments"],
    [{ type: S, validate: "decimal()" }, "expected `decimal(2)` or `decimal(2, 4)`"],
    [{ type: S, validate: "decimal(4, 2)" }, "expected inclusive decimal bounds with min <= max"],
    [{ type: S, validate: "decimal(1, 2, 3)" }, "expected `decimal(2)` or `decimal(2, 4)`"],
    [{ type: S, validate: "decimal(-1)" }, "expected `decimal(2)` or `decimal(2, 4)`"],
    [{ type: S, validate: 'multiple_of("0.01")' }, "expected a finite numeric literal"],
    [{ type: S, validate: 'after("")' }, "name the field without quotes, as in `country` or `shipping.country`"],
    [{ type: S, validate: "before(2024)" }, "expected `before(other_field)`"],
    [{ type: S, validate: "before_or_equal(first, second)" }, "expected `before_or_equal(other_field)`"],
    [{ type: t.u32(), validate: "lt()" }, "expected `lt(other_field)`"],
    [{ type: t.u32(), validate: "lte(first, second)" }, "expected `lte(other_field)`"],
    [{ type: t.u32(), validate: 'min_value("1")' }, "expected a finite numeric literal"],
    [{ type: t.u32(), validate: "max_value(true)" }, "expected a finite numeric literal"],
    [{ type: t.f64(), validate: "min_value(1e400)" }, "expected a finite numeric literal"],
    [{ type: t.u32(), validate: "between(1)" }, "expected `between(1, 10)`"],
    [{ type: t.u32(), validate: "between(1, 2, 3)" }, "expected `between(1, 10)`"],
    [{ type: t.u32(), validate: 'between("1", 2)' }, "expected a finite numeric literal"],
    [{ type: S, validate: "url()" }, "expected `url` or `url(\"https\", ...)`"],
    [{ type: S, validate: 'url("")' }, "expected a scheme such as `https`, without `://`"],
    [{ type: S, validate: 'url("https://")' }, "expected a scheme such as `https`, without `://`"],
    [{ type: S, validate: 'url("1http")' }, "expected a scheme such as `https`, without `://`"],
    [{ type: S, validate: 'url("http", "http scheme")' }, "expected a scheme such as `https`, without `://`"],
    [{ type: S, validate: 'email("dns")' }, "`email` takes no arguments"],
    [{ type: S, validate: "one_of()" }, "expected `one_of(\"value\", ...)`"],
    [{ type: S, validate: "digits_between(4, 2)" }, "expected inclusive digit bounds with min <= max"],
    [{ type: S, validate: "min_length(-1)" }, "expected `min_length(10)`"],
    [{ type: O, validate: 'present_if(other, "a", "b")' }, "expected `present_if(other_field, value)`"],
    [{ type: S, validate: "bail, bail" }, "duplicate validation rule"],
    [{ type: t.vec(S), validate: "each(bail, bail)" }, "duplicate validation rule"],
    [{ type: S, validate: 'label = "a", label = "b"' }, "duplicate validation label"],
    [{ type: S, validate: 'invalid = "a", invalid = "b"' }, "duplicate `invalid` message"],
    [{ type: S, validate: ['label = "a"', 'label = "b"'] }, "duplicate validation label"],
    [{ type: S, validate: ['invalid = "a"', 'invalid = "b"'] }, "duplicate `invalid` message"],
    [{ type: t.vec(S), validate: 'each(label = "a")' }, "chain `.label(\"...\")` onto `each(...)`, as in `each(...).label(\"...\")`"],
    [{ type: t.vec(S), validate: 'each(invalid = "a")' }, "chain `.invalid(\"...\")` onto `each(...)`, as in `each(...).invalid(\"...\")`"],
    [{ type: t.vec(S), validate: 'each(required).label("a").label("b")' }, "duplicate validation label"],
    [{ type: t.vec(S), validate: 'each(required).invalid("a").invalid("b")' }, "duplicate `invalid` message"],
    [{ type: t.vec(S), validate: 'each(required).message("a")' }, "expected `.label(\"...\")` or `.invalid(\"...\")`"],
    [{ type: S, serde: { skip: true }, validate: 'label = "a"' }, "a skipped input field cannot have validation rules"],
    [{ type: S, validate: "email = 3" }, "`email` takes no arguments"],
    [{ type: S, validate: "required, required" }, "duplicate validation rule"],
    [{ type: S, validate: "max_length(-1)" }, "expected `max_length(10)`"],
    [{ type: S, validate: "each" }, "`each` requires a `Vec` or map field"],
    [{ type: t.vec(Item), validate: "each, each" }, "a field takes one `nested`, `each`, or bare `#[validate]`"],
    [{ type: t.vec(S), validate: "each(required, required)" }, "duplicate validation rule"],
    [{ type: t.vec(t.vec(S)), validate: "each(each)" }, "use a validated item struct for nested `each` rules"],
    [{ type: t.vec(Item), serde: { skip: true }, validate: "each" }, "a skipped input field cannot have validation rules"],
    [{ type: t.vec(Item), validate: "nested, each" }, "a field takes one `nested`, `each`, or bare `#[validate]`"],
    [{ type: Item, validate: "nested, nested" }, "a field takes one `nested`, `each`, or bare `#[validate]`"],
    [{ type: Item, validate: [true, true] }, "a field takes one `nested`, `each`, or bare `#[validate]`"],
    [{ type: Item, validate: [true, "nested"] }, "a field takes one `nested`, `each`, or bare `#[validate]`"],
    [{ type: t.vec(Item), validate: [true, "each"] }, "a field takes one `nested`, `each`, or bare `#[validate]`"],
    [{ type: Item, serde: { skip: true }, validate: [true] }, "a skipped input field cannot have validation rules"],
    [{ type: t.vec(Item), validate: "each(nested)" }, "use a validated item struct for nested `each` rules"],
    [{ type: O, validate: "required_if(mode)" }, "expected `required_if(other_field, value)`"],
    [{ type: O, validate: 'required_if(mode, "a", "b")' }, "expected `required_if(other_field, value)`"],
    [{ type: O, validate: "required_with()" }, "expected `required_with(other_field, ...)`"],
    [{ type: t.vec(S), validate: "min_items(-1)" }, "expected `min_items(10)`"],
    [{ type: t.vec(S), validate: "distinct, distinct" }, "duplicate validation rule"],
    [{ type: Item, serde: { skip: true }, validate: "nested" }, "a skipped input field cannot have validation rules"],
    [{ type: Item, serde: { flatten: true } }, "`Validate` doesn't support this serde attribute; declare the fields directly, or give the field its own type that derives `Newtype`"],
    [{ type: S, serde: { deserializeWith: "custom" } }, "`Validate` doesn't support this serde attribute; declare the fields directly, or give the field its own type that derives `Newtype`"],
    [{ type: S, serde: { skip: true }, validate: "required" }, "a skipped input field cannot have validation rules"],
  ];
  for (const [decl, expected] of cases) {
    // `mode`, `other` etc. are fields of the struct in the Rust test only when they are `value`; the
    // others are unknown references, which the reference check reports after the usage errors above.
    assert.equal(err({ value: decl as FieldInput, mode: { type: S }, other: { type: S }, another: { type: S }, first: { type: S }, second: { type: S }, a: { type: S }, b: { type: S } }), expected, JSON.stringify(decl.validate));
  }
  // Enums and tuple structs have no TypeScript counterpart; a non-struct is the same error.
  for (const notAStruct of [null, "One", ["String"]]) {
    assert.equal(err(notAStruct as never), "`Validate` requires a struct with named fields");
  }
});

test("transform_attributes_expand_and_reject_invalid_usage", async () => {
  const Register = input({
    email: { type: S, transform: "lowercase", validate: "required, email, confirmed" },
    country: { type: t.option(S), transform: "uppercase" },
    name: { type: S },
  }, { anyone: true });
  const value = await Register.validate({
    email: "Ada@Example.COM", email_confirmation: "ADA@example.com", country: "gb", name: "Ada",
  });
  assert.deepEqual(value, { email: "ada@example.com", country: "GB", name: "Ada" });

  assert.equal(err({ email: { type: S } }, { transform: "lowercase" }),
    "`#[transform(..)]` goes on individual fields, not the struct");
  for (const [transform, expected] of [
    [true, "use `#[transform(lowercase)]` or `#[transform(uppercase)]`"],
    ['= "lowercase"', "use `#[transform(lowercase)]` or `#[transform(uppercase)]`"],
    ["", "use `#[transform(lowercase)]` or `#[transform(uppercase)]`"],
    ["lowercase, uppercase", "use either `#[transform(lowercase)]` or `#[transform(uppercase)]`, not multiple transforms"],
    ["trim", "unknown transform `trim`; use `lowercase` or `uppercase`"],
    [["lowercase", "uppercase"], "duplicate `#[transform(..)]` attribute; choose either `lowercase` or `uppercase`"],
  ] as const) {
    assert.equal(err({ email: { type: S, transform: transform as never } }), expected, JSON.stringify(transform));
  }
  assert.equal(err({ email: { type: S, serde: { skip: true }, transform: "lowercase" } }),
    "a skipped input field cannot have a transform");
});

test("references_name_rust_fields_and_reject_unknown_ones", () => {
  assert.equal(
    err({
      shipping_country: { type: S },
      phone_number: { type: t.option(S), validate: 'required_if(shippingCountry, "US")' },
    }, { serde: { renameAll: "camelCase" } }),
    "`shippingCountry` isn't a field of this struct; name the Rust field; did you mean `shipping_country`?",
  );
});
