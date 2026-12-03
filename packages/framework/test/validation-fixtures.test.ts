/**
 * The data-driven tests of `laravel-rust-0.1.4/tests/validation*.rs`. Each Rust test loads a
 * JSON fixture captured from Laravel's classic validator and runs a table of
 * `{rule, args, input, errors}` rows through `Rules::validate`; this runs the same rows,
 * with the same harness for each fixture, through the TypeScript `Rules`.
 *
 * `expected_errors` is the Rust port's own expectation where it deliberately differs from
 * classic Laravel; it wins over `errors`, as in the Rust harness.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Number as Num, Rule, Rules, ValidationError, type InputObject } from "../src/validation/index.ts";

type Fixture = Record<string, any>;

/**
 * The fixtures keep one object per line. The raw line is kept with each, because two things
 * JavaScript's `JSON.parse` erases decide a few rows (see {@link deviates}).
 */
function load(name: string): Fixture[] {
  const text = readFileSync(new URL(`./fixtures/validation/${name}.json`, import.meta.url), "utf8");
  // Split the top-level array into its elements' source text, tracking strings and nesting.
  const elements: string[] = [];
  let depth = 0;
  let inString = false;
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") {
      if (depth === 1 && c === "{") start = i;
      depth += 1;
    } else if (c === "}" || c === "]") {
      depth -= 1;
      if (depth === 1 && c === "}") elements.push(text.slice(start, i + 1));
    }
  }
  return elements.map((raw) => ({ ...(JSON.parse(raw) as Fixture), __raw: raw }));
}

/** Number literals outside strings, in a line of JSON. */
function numberLiterals(raw: string): string[] {
  const literals: string[] = [];
  let inString = false;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw[i]!;
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else {
      const match = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(raw.slice(i));
      if (match && !/[\w.]/.test(raw[i - 1] ?? "")) {
        literals.push(match[0]);
        i += match[0].length - 1;
      }
    }
  }
  return literals;
}

/**
 * Rows the TypeScript port cannot decide the way Rust does, because the input differs after
 * `JSON.parse`, not because a rule differs:
 * - a float literal with an integral value (`1.0`, `-0.0`, `1e3`) reads as the integer `1`, `0`, `1000`;
 *   Rust's `serde_json::Number` remembers it was a float, which several rules (and `decimal`)
 *   treat differently;
 * - an integer literal beyond 2^53 loses its low digits (`9007199254740993` reads as `...992`);
 * - an object whose index keys are not ascending (`{"1": .., "0": ..}`) is reordered by JavaScript,
 *   so `list` can't see it was not in index order.
 */
function deviates(fixture: Fixture): boolean {
  const raw = fixture.__raw as string;
  const floatLiteral = numberLiterals(raw).some((literal) =>
    (/[.eE]/.test(literal) || literal === "-0") && Number.isInteger(Number(literal)));
  const unordered = /\{"1":[^{}]*"0":/.test(raw);
  const imprecise = numberLiterals(raw).some((literal) => !/[.eE]/.test(literal) && !Number.isSafeInteger(Number(literal)));
  return floatLiteral || unordered || imprecise;
}

/** `validation.rs:errors`: the field errors of `rules` against `input`, or `{}`. */
async function errors(rules: Rules, input: unknown): Promise<Record<string, string[]>> {
  try {
    await rules.validate(input as InputObject);
    return {};
  } catch (error) {
    if (error instanceof ValidationError && error.kind === "invalid") return error.invalidInput!.errors();
    throw error;
  }
}

/** Runs every fixture and reports all the mismatches at once, as the Rust tests do. */
async function check(
  fixtures: Fixture[],
  run: (fixture: Fixture) => Promise<Record<string, string[]>>,
  describe: (fixture: Fixture) => string = (fixture) => fixture.name ?? JSON.stringify(fixture),
  skip: (fixture: Fixture) => boolean = deviates,
): Promise<void> {
  const failures: string[] = [];
  let ran = 0;
  let skipped = 0;
  for (const fixture of fixtures) {
    if (skip(fixture)) { skipped += 1; continue; }
    ran += 1;
    const actual = await run(fixture);
    const expected = fixture.expected_errors ?? fixture.errors;
    try {
      assert.deepEqual(actual, expected);
    } catch {
      failures.push(`${describe(fixture)}: actual ${JSON.stringify(actual)} expected ${JSON.stringify(expected)}`);
    }
  }
  assert.ok(ran > 0);
  assert.ok(skipped <= fixtures.length * 0.15, `${skipped} of ${fixtures.length} rows skipped`);
  assert.equal(failures.length, 0, `${failures.length} of ${ran} mismatches:\n${failures.join("\n")}`);
  console.log(`  fixtures: ${ran} ran, ${skipped} skipped (JSON number form / key order)`);
}

const ctor = Rule as unknown as Record<string, (...args: any[]) => Rule>;
const camel = (name: string): string => name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/** `validation_catalog.rs:fixture_rule`. */
function fixtureRule(name: string, args: any[]): Rule {
  const reference = (): string => args[0];
  const values = (): string[] => args;
  switch (name) {
    case "uuid": return Rule.uuid(undefined);
    case "min_length": case "digits": case "min_digits": case "max_digits": case "max_length":
      return ctor[camel(name)]!(args[0]);
    case "accepted_if": case "declined_if": case "present_if": case "present_unless": case "missing_if":
    case "missing_unless": case "required_unless": case "prohibited_unless": case "required_if": case "prohibited_if":
      return ctor[camel(name)]!(reference(), args[1]);
    case "required_if_accepted": case "required_if_declined": case "prohibited_if_accepted":
    case "prohibited_if_declined": case "same": case "different":
      return ctor[camel(name)]!(reference());
    case "required_with_all": case "required_without": case "required_without_all": case "present_with":
    case "present_with_all": case "missing_with": case "missing_with_all": case "prohibits": case "starts_with":
    case "ends_with": case "doesnt_start_with": case "doesnt_end_with": case "one_of": case "not_one_of":
    case "required_with":
      return ctor[camel(name)]!(values());
    case "digits_between": return Rule.digitsBetween(args[0], args[1]);
    default: return ctor[camel(name)]!();
  }
}

function labelled(rules: Rules, labels: Record<string, string> | undefined): Rules {
  for (const [name, label] of Object.entries(labels ?? {})) rules.label(name, label);
  return rules;
}

test("rule_semantics_and_messages_match_classic_fixtures", async () => {
  await check(load("validation"), async (fixture) => {
    const rules: Rule[] = [];
    let nullable = false;
    for (const rule of fixture.rules.split("|")) {
      if (rule === "required") rules.push(Rule.required());
      else if (rule === "string") rules.push(Rule.string());
      else if (rule === "max:2") rules.push(Rule.maxLength(2));
      else if (rule === "nullable") nullable = true;
      else throw new Error(`fixture rule ${rule}`);
    }
    const set = new Rules().field("value", rules);
    if (nullable) set.nullable("value");
    return errors(set, fixture.input);
  });
});

test("catalog_rules_and_default_messages_match_classic", async () => {
  await check(load("validation-catalog"), async (fixture) => {
    const rules = new Rules();
    if (fixture.rule === "min_length" || fixture.rule === "max_length") rules.field("test_value", [Rule.string()]);
    rules.field("test_value", [fixtureRule(fixture.rule, fixture.args)]);
    if (fixture.nullable === true) rules.nullable("test_value");
    return errors(labelled(rules, fixture.labels), fixture.input);
  });
});

test("numeric_field_comparisons_and_complete_messages_match_classic", async () => {
  await check(load("validation-comparisons"), async (fixture) => {
    const rules = new Rules()
      .field("maximum", [ctor[fixture.rule]!("minimum")!])
      .label("maximum", "Maximum price")
      .label("minimum", "Minimum price");
    if (fixture.nullable === true) rules.nullable("maximum");
    return errors(rules, fixture.input);
  }, (f) => `${f.rule} ${JSON.stringify(f.input)} nullable=${f.nullable}`);
});

test("calendar_rules_match_classic_or_the_explicit_date_policy", async () => {
  await check(load("validation-dates"), async (fixture) => {
    const rule = fixture.rule === "date" ? Rule.date() : ctor[camel(fixture.rule)]!("starts_on");
    const rules = new Rules().field("event_date", [rule]).label("event_date", "Event date").label("starts_on", "Start date");
    if (fixture.nullable === true) rules.nullable("event_date");
    return errors(rules, fixture.input);
  }, (f) => `${f.rule} ${JSON.stringify(f.input)}`);
});

test("datetimes_match_classic_or_the_explicit_format_and_precision_policy", async () => {
  await check(load("validation-datetime"), async (fixture) => {
    const rules: Rule[] = [Rule.bail(), Rule.datetime()];
    if (fixture.rule !== "datetime") rules.push(ctor[camel(fixture.rule)]!("starts_at"));
    const set = new Rules().field("event_time", rules).label("event_time", "Event time").label("starts_at", "Start time");
    if (fixture.nullable === true) set.nullable("event_time");
    return errors(set, fixture.input);
  }, (f) => `${f.rule} ${JSON.stringify(f.input)}`);
});

test("decimal_places_and_exact_multiples_match_classic_and_explicit_json_policy", async () => {
  await check(load("validation-decimals"), async (fixture) => {
    const [first, second] = fixture.args as number[];
    let rule: Rule;
    if (fixture.rule === "decimal" && second === undefined) rule = Rule.decimal(first!);
    else if (fixture.rule === "decimal") rule = Rule.decimalBetween(first!, second!);
    else rule = Rule.multipleOf(first!);
    const rules = new Rules().field("amount", [rule]).label("amount", "Amount");
    if (fixture.nullable === true) rules.nullable("amount");
    return errors(rules, fixture.input);
  }, (f) => `${f.rule} ${JSON.stringify(f.args)} ${JSON.stringify(f.input)}`);
});

test("numeric_rules_and_messages_match_classic", async () => {
  const bound = (value: unknown): Num => (typeof value === "string" ? new Num(value) : Num.from(value as number));
  await check(load("validation-numeric"), async (fixture) => {
    const [a, b] = fixture.args;
    const rule = fixture.rule === "min_value" ? Rule.minValue(bound(a))
      : fixture.rule === "max_value" ? Rule.maxValue(bound(a)) : Rule.between(bound(a), bound(b));
    const rules = new Rules().field("quantity", [rule]).label("quantity", "Quantity");
    if (fixture.nullable === true) rules.nullable("quantity");
    return errors(rules, fixture.input);
  }, (f) => `${f.rule} ${JSON.stringify(f.args)} ${JSON.stringify(f.input)}`);
});

test("membership_matches_classic_with_explicit_strict_contains_differences", async () => {
  await check(load("validation-membership"), async (fixture) => {
    const rule = fixture.rule === "contains" ? Rule.contains(fixture.values) : Rule.doesntContain(fixture.values);
    const rules = new Rules().field("value", [rule]).label("value", "Values");
    if (fixture.nullable === true) rules.nullable("value");
    return errors(rules, fixture.input);
  }, (f) => JSON.stringify(f));
});

test("builtin_message_overrides_and_labels_match_classic_fixtures", async () => {
  await check(load("validation-messages"), async (fixture) => {
    const withMessage = (rule: Rule, key: string): Rule => {
      const message = fixture.messages?.[key];
      return typeof message === "string" ? rule.message(message) : rule;
    };
    let rules: Rules;
    switch (fixture.kind) {
      case "scalar":
        rules = new Rules().nullable("value").field("value", [
          withMessage(Rule.required(), "value.required"),
          withMessage(Rule.string(), "value.string"),
          withMessage(Rule.maxLength(2), "value.max"),
        ]);
        break;
      case "string":
        rules = new Rules().nullable("value").field("value", [withMessage(Rule.string(), "value.string")]);
        break;
      case "if":
        rules = new Rules().nullable("value").field("value", [withMessage(Rule.requiredIf("other", "ship"), "value.required_if")]);
        break;
      case "with":
        rules = new Rules().nullable("value").field("value", [withMessage(Rule.requiredWith(["other", "second"]), "value.required_with")]);
        break;
      case "min":
        rules = new Rules().nullable("tags").field("tags", [withMessage(Rule.minItems(2), "tags.min")]);
        break;
      case "prohibited":
        rules = new Rules().nullable("value").field("value", [withMessage(Rule.prohibitedIf("other", "ship"), "value.prohibited_if")]);
        break;
      case "confirmed":
        rules = new Rules().nullable("value").field("value", [withMessage(Rule.confirmed(), "value.confirmed")]);
        break;
      case "list":
        rules = new Rules().nullable("tags").field("tags", [withMessage(Rule.maxItems(1), "tags.max")])
          .eachValue("tags", [
            withMessage(Rule.required(), "tags.*.required"),
            withMessage(Rule.string(), "tags.*.string"),
            withMessage(Rule.maxLength(2), "tags.*.max"),
          ])
          .nullableItems("tags");
        break;
      default: throw new Error(`fixture kind ${fixture.kind}`);
    }
    for (const [name, label] of Object.entries((fixture.labels ?? {}) as Record<string, string>)) {
      if (name.endsWith(".*")) rules.itemLabel(name.slice(0, -2), label);
      else rules.label(name, label);
    }
    return errors(rules, fixture.input);
  });
});

test("uuid_versions_and_patterns_match_classic_with_explicit_syntax_differences", async () => {
  await check(load("validation-patterns"), async (fixture) => {
    let rule: Rule;
    if (fixture.rule === "uuid") rule = Rule.uuid(fixture.argument === null ? undefined : fixture.argument);
    else if (fixture.rule === "regex") rule = Rule.regex(fixture.argument);
    else rule = Rule.notRegex(fixture.argument);
    const rules = new Rules().field("value", [rule]).label("value", "Value");
    if (fixture.nullable === true) rules.nullable("value");
    return errors(rules, fixture.input);
  }, (f) => JSON.stringify(f));
});

test("collection_shapes_match_classic_error_maps_and_unexpected_key_messages", async () => {
  await check(load("validation-shapes"), async (fixture) => {
    let rule: Rule = fixture.rule === "list" ? Rule.list()
      : fixture.rule === "allowed_keys" ? Rule.allowedKeys(fixture.keys) : Rule.requiredKeys(fixture.keys);
    if (typeof fixture.message === "string") rule = rule.message(fixture.message);
    const rules = new Rules().field("value", [rule]).label("value", "Preferences");
    if (fixture.nullable === true) rules.nullable("value");
    return errors(rules, fixture.input);
  }, (f) => JSON.stringify(f));
});

test("address_rules_match_classic_or_the_documented_policy", async () => {
  await check(load("validation-addresses"), async (fixture) => {
    const rule = fixture.rule === "email" ? Rule.email()
      : Rule.url(fixture.schemes.length === 0 ? ["http", "https"] : fixture.schemes);
    const rules = new Rules().field("contact", [rule]).label("contact", "Contact address");
    if (fixture.nullable === true) rules.nullable("contact");
    return errors(rules, fixture.input);
  }, (f) => `${f.rule} ${JSON.stringify(f.input)} ${JSON.stringify(f.schemes)}`);
});
