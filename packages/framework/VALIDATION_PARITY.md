# Validation parity with Laravel Rust 0.1.4

`@laravel-ts/framework/validation` (`src/validation/`) ports `laravel-rust-http-0.1.4/src/validation/`
(the rules, `InvalidInput`, `RuleError`, `ValidationError`, the request integration and the error
responses) and `laravel-rust-validation-macros-0.1.4` (the `#[derive(Validate)]` macro).

Every file names the Rust file it ports. Message text and JSON shapes are the Rust ones, byte for
byte, wherever a Rust test asserts them.

## The API

```ts
import {
  input, t, Rule, Rules, valid, validateRequest, validateResult, invalid,
  InvalidInput, ValidationError,
} from "@laravel-ts/framework/validation";

// `#[derive(Deserialize, Validate)] #[validate(anyone)] struct StorePost { ... }`
const StorePost = input({
  title: { type: t.string(), validate: "bail, required, max_length(255)" },
  tags:  { type: t.vec(t.string()), validate: 'max_items(10), each(required, max_length(50)).label("tag")' },
  email: { type: t.option(t.string()), transform: "lowercase", validate: "email, confirmed" },
}, { anyone: true });

// `route.post("/posts", |Valid(post): Valid<StorePost>| ...)`
route.post("/posts", valid(StorePost, (post) => json(post)));

// `let post: StorePost = request.validate().await?;`
const post = await validateRequest(request, StorePost);           // throws a 422 on invalid input
// `match request.validate::<T>().await { Err(ValidationError::Invalid(errors)) => ... }`
const result = await validateResult(request, StorePost);           // { ok, value } | { ok: false, error }

// Standalone, without a request: `Rules::new().field(..)` and `Rules::validate`
await new Rules().field("name", [Rule.required(), Rule.string(), Rule.maxLength(100)]).validate({ name: "Taylor" });
```

| Rust | TypeScript | Notes |
|---|---|---|
| `Rule` constructors (`Rule::max_length(5)`) | `Rule.maxLength(5)` | every built-in; `Rule.custom(rule)`; `.message("...")` |
| `Rules::new().field(..).label(..).nullable(..).each_value(..)` | `new Rules().field(..).label(..).nullable(..).eachValue(..)` | same builder, camelCase |
| `Rules::validate(&input)` | `await rules.validate(input)` | rejects with `ValidationError` |
| `InvalidInput` | `InvalidInput` | `with`/`add`/`errors()`/`forForm`/`form`/`toString`/`toJSON` |
| `RuleError::invalid`, `Field::reject` | `RuleError.invalid`, `field.reject(..)` | a custom rule returns it, or throws to fail |
| `ValidationError::{Invalid, Failed}` | `ValidationError` with `kind: "invalid" \| "failed"` | |
| `invalid!(email => "..")` | `invalid({ email: ".." })` or `invalid([["email", ".."]])` | throws a 422 |
| `Valid<T>` | `valid(type, handler)` | the handler's input is validated first |
| `Request::validate::<T>()` | `validateRequest(request, type)` / `validateResult` | `authorize` runs first |
| 422 `{ "message", "errors" }` | `InvalidInputError` → `renderError` | below |
| `PasswordRule`, `Rule::password()` | `PasswordRule.min(8).letters()`, `Rule.password()` | `setDefaultPasswordRule` is the container default |

### The derive macro, as `input()`

Rust has no run time types and TypeScript has no attributes and no derive macros. A struct becomes
`input(fields, options)`:

| `#[derive(Validate)]` | `input()` |
|---|---|
| a struct's fields, in order | the keys of `fields`, in order |
| the field's Rust type (`Option<String>`, `Vec<u32>`, `Uuid`) | `type: t.option(t.string())`, `t.vec(t.u32())`, `t.uuid()` |
| `#[validate(required, max_length(255))]` | `validate: "required, max_length(255)"` — the body of the attribute, parsed by the same grammar |
| several `#[validate(..)]` attributes | `validate: ["required", "max_length(255)"]` |
| a bare `#[validate]` | `validate: [true]` |
| a custom rule expression (`Slug.message("..")`) | a value: `Rule.custom(slug).message("..")` in the `validate` array |
| `#[serde(rename_all = "camelCase")]` | `options.serde.renameAll` |
| `#[serde(rename = "x", alias = "y", skip, default)]` | `serde: { rename, alias: [..], skip, default }` on the field |
| `#[serde(flatten)]`, `deserialize_with`, … | accepted by the type, rejected by `input()` with the macro's message |
| `#[transform(lowercase)]` | `transform: "lowercase"` |
| `#[validate(anyone)]`, `authenticated`, `authorize(..)`, `form = "x"` | `options.anyone`, `.authenticated`, `.authorize(fn)`, `.form`; or `options.validate: 'form = "x", anyone'` |
| `#[laravel::query]` / `QueryInput` | `expandQuery(fields, options)` (the lenient-field analysis) |

`input()` runs the derive's expansion (`expand`, `declare.ts`) when it is called, so every
declaration error the macro reports at compile time is a `DeclarationError` thrown when the module
that defines the validator loads: an unknown rule with its "did you mean" hint, a rule that takes the
wrong arguments (`expected \`max_length(10)\``), a duplicate rule, `each` on a field that isn't a list,
an invalid regex or `date_format`, a reference to a field the struct doesn't have, a `unique` on a
list. The messages are the macro's, and `test/validation-macro.test.ts` asserts them. The rules and
their arguments are checked once, at definition, never on a request.

The attribute grammar is a port of what `syn` parses for these inputs: identifiers, string and number
literals, `r"raw"` strings, `a::b::<T>` paths, and `.method()` chains (`dsl.ts`, `builtins.ts`). A
rule written as a Rust expression (`Slug::new().max_length(5)`) has no TypeScript meaning; pass a
`Rule` value instead.

`t.*` field types stand in for the Rust types serde decodes into. `decodeStruct` is `typed.rs`: a
value that doesn't fit its type becomes the same message (`integer`, `between 0 and 255`, `selected`,
`prohibited` for `deny_unknown_fields`, `invalid`, `required` for a missing or null value), and a
failed field doesn't hide later ones. The decoded value is the typed result of `validate`.

### The HTTP integration

- `requestInput(request)` is `Request::load_input` and `input_tree`: JSON, urlencoded (with
  `items[0][sku]` nesting) and multipart bodies (files are Fetch `File`s), read once, with the
  `TrimStrings` / `ConvertEmptyStringsToNull` transforms the middleware registered. Like Rust's
  `Valid`, it reads the body only: query parameters are ignored.
- `validateRequest` throws an `InvalidInputError` (an `HttpError` with status 422). The response
  boundary renders it through `RENDER_ERROR` (a new hook in `http/response.ts`, `renderError`): for a
  request that expects JSON (an API route, `Accept: application/json`, or an `XMLHttpRequest`) the
  body is `{"message": "The name field is required. (and 1 more error)", "errors": {"name": [...]}}`,
  as `invalid_input.rs:render` writes it. Every other request gets the usual negotiated `422` error
  page with the same summary as its message.
- `http/router.ts` gained `post`, `put`, `patch` and `delete`, because a validated input is read from a
  body and the router only knew `GET`. A path takes one route per method; `HEAD` still uses `GET`; a
  path with no route for the method is 405 with an `Allow` that lists the methods it has (`GET,HEAD`
  for the chirper routes, unchanged).

## Ported tests

`laravel-rust-http-0.1.4` has no `tests/` directory; the integration tests for validation are
`laravel-rust-0.1.4/tests/validation*.rs`, which this port counts as the "tests that cover validation".

| Rust | Tests | Ported | Where |
|---|---|---|---|
| `laravel-rust-validation-macros-0.1.4/src/validation/tests.rs` | 18 | **18** | `test/validation-macro.test.ts` |
| `http/src/validation/invalid_input.rs` | 2 | **2** | `test/validation-inline.test.ts` |
| `http/src/validation/messages.rs` (the golden default-message table) | 1 | **1** | `test/validation-inline.test.ts` |
| `http/src/validation/typed.rs` | 8 | **5** (one adapted) | `test/validation-inline.test.ts` |
| `laravel-rust-0.1.4/tests/validation*.rs`: the 12 data-driven tests over `fixtures/validation*.json` | 12 | **12** (about 3,400 rows) | `test/validation-fixtures.test.ts` |
| `tests/validation.rs`, `tests/validation_catalog.rs`: the request and 422 tests | 13 | **13** (some adapted) | `test/validation-http.test.ts` |

The fixture files are the Rust repository's, copied unchanged to `test/fixtures/validation/`:
`validation`, `-catalog`, `-comparisons`, `-dates`, `-datetime`, `-decimals`, `-numeric`, `-membership`,
`-messages`, `-patterns`, `-shapes`, `-addresses`, `-default-messages`. Each test uses the Rust test's
own harness for its fixture and compares `errors` (or `expected_errors`, the Rust port's own
expectation where it differs from classic Laravel) exactly.

53 tests pass on Node 24, Bun and Deno (`node --test`, `bun test`, `deno test`).

### Adapted, not skipped

- `reading_large_input_again_is_bounded`: the first message (`10000.sku`) is exact. Rust's second
  assertion (`errors.len() < 20`) describes serde's two-pass reading; this decoder reads once and stops
  reporting at `MAX_READINGS` (256), which the test asserts instead.
- `serialize_only_renames_keep_the_deserialize_name`: serde's `serialize = ".."` renames don't exist
  here; the test asserts the deserialize names.
- `custom_rules_are_paths_and_expressions…`: custom rules are values, so the Rust paths
  (`ascii::Identifier`, `list::Custom`) become `Rule.custom(..)` values, and naming one in the attribute
  text is an error that says so.
- The `misuse` and `rejects_rules…` tests end with enums and tuple structs; the TypeScript counterpart is
  passing something that isn't an object of fields, with the same message.
- Signup and shipment tests compare error maps without key order: JavaScript puts integer-like keys
  (`"7"`, `"2"`) first, where Rust's `IndexMap` keeps submission order.

### Rows the fixtures skip, and why

The data-driven tests skip a row only when `JSON.parse` has already changed its input:

- A float literal with an integral value (`1.0`, `-0.0`, `1e3`) reads as the integer `1`, `0`, `1000`.
  `serde_json::Number` remembers it was a float, and `accepted`, `alpha_num`, `decimal` and a few more
  rules treat the two differently. (About 5 % of the rows.)
- An integer above 2⁵³ loses its low digits.
- An object whose index keys aren't ascending (`{"1": .., "0": ..}`) is reordered, so `list` can't see it
  wasn't in index order.

Each test asserts that at most 15 % of its rows are skipped, and logs the counts.

## Skipped

| What | Why |
|---|---|
| `current_password` | needs the authentication layer (`identity::check_password`); the rule exists and throws, saying so |
| `unique`, `exists` | `Rule::unique`/`exists` are fully **declared and checked** (the macro's `unique(Model::column)`, `ignore = user`, `ignore = route::<Model>(..)`, `filter = ..`, column checks, "point to each" — 8 macro tests), but not executed: the database layer has no `DatabaseRules`, model-key lookup or `col()` filter builder to run them. `setDatabaseRuleRunner()` takes the runner (the `Lookup` describes the check); with none installed they throw an error naming it |
| `authorize(PostPolicy::update, route("post"))`, `authenticated` | no auth or policy layer. Parsed and recorded; running one throws (`authenticated` is a 401) |
| Redirect back with flashed errors and old input (`Redirect::with_errors`, `View::with_errors`, `form_errors`), form-named error pages, Inertia | need a session and the view layer. A non-JSON request gets the `422` error page, which is what Rust renders when `request.session()` fails (`browser_forms_without_a_session_receive_the_error_page`) |
| Password scrubbing (`hide_passwords`, `Request::Debug` redaction) | exists to keep passwords out of the session's old input; without a session there is nothing to scrub. `Rule.password()` and the 72-byte limit are ported |
| `#[laravel::query]` / `QueryInput` at run time (lenient fallbacks) | `expandQuery` computes the lenient fields (the macro test); the request-side `Request::query::<T>()` is not wired |
| Typed field kinds with no run time TypeScript meaning: `Newtype`, `BigDecimal` precision, `jiff` civil date-times / zoned / durations, sets and maps keyed by non-strings, serde `default = fn`, `untagged` enums | `t.date()`, `t.timestamp()`, `t.uuid()`, `t.ip()`, `t.decimal()` cover what the rules need; the rest are Rust type-system features |
| `typed.rs`: `ulid_target_detects_wrapped_ulids`, `decimal_target_detects_wrapped_decimals`, `decimal_index_set_and_index_map_reject_extreme_exponents…` | the first two test Rust generics (`PhantomData<Option<Box<Ulid>>>`); the third needs arbitrary-precision JSON numbers (`1e9223372036854775807`), which `JSON.parse` turns into `Infinity` |
| About 215 further tests in `tests/validation*.rs` | The ones that need a session, views, the database, the auth layer or Rust types are above. The rest, which would run on this port, were not ported in the time available: `validation_async.rs` (async and recording custom rules, the `validation-rules.json` and `validation-bail.json` fixtures), `validation_classic.rs` and `validation_composition.rs` (nested and composed structs, `validation-nested.json`, `validation-composition.json`), `validation_dates/datetime/time.rs` struct tests, `validation_transforms.rs`, `validation_numeric/decimals/comparisons.rs` struct tests, and the long tail of `validation.rs` (aliases through nested structs, map key canonicalization, sparse-index rules). Their fixture files are not copied |

## Differences that come from JavaScript

- JSON numbers don't remember `1` vs `1.0`, or digits past 2⁵³ (above).
- Objects order integer-like keys first (above). `InvalidInput.entries()` keeps insertion order as a
  `Map`; `errors()` is a plain object, so `{"7": .., "2": ..}` serializes `2` first.
- `regex` patterns are Rust syntax compiled to a Unicode `RegExp`: look-around and backreferences are
  rejected (Rust has none), `\A`/`\z` are translated, `\pL` is `\p{L}`. `.` also stops at `\r`,
  ` ` and ` `.
- `url` and `email` are checked with the WHATWG `URL` and a port of `valid_email`'s rules; the `url`
  crate's syntax-violation callback has no JavaScript equivalent, so the violations the fixtures
  exercise (bad percent escapes, characters it would encode) are rejected explicitly.
- `date_format` parses fixed-width fields (what jiff's round-trip check amounts to) for
  `%Y %y %m %d %e %j %H %I %M %S %p %b %B %a %A %F %T %R %z %Z`.
