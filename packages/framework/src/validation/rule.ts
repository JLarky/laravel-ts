import * as check from "./checks.ts";
import { Num } from "./decimal.ts";
import { RuleError } from "./errors.ts";
import { Field } from "./field.ts";
import { rawScalarText, type InputValue } from "./input.ts";
import { Message } from "./messages.ts";
import { formatted } from "./dates.ts";
import { compileRegex, RegexError } from "./regex.ts";

/**
 * `rules.rs` `ValidationRule`: a custom rule, written by an application or package.
 *
 * `validate` returns `undefined` to accept, or `field.reject("The :attribute ...")` /
 * `RuleError.invalid(text)` to reject. Any error it throws stops validation and reaches the
 * error handler (Rust's `RuleError::Failed`). A rule doesn't run on missing values, blank
 * strings, or null on a nullable field, unless it's `implicit`.
 */
export interface ValidationRule {
  validate(field: Field): RuleError | undefined | void | Promise<RuleError | undefined | void>;
  readonly implicit?: boolean;
}

/** `rules.rs` `DatabaseRule`: a rule that queries the database, such as `unique` and `exists`. */
export interface DatabaseRule {
  readonly kind: "unique" | "exists";
  readonly table: string;
  readonly column: string;
  check(field: Field): Promise<Message | undefined> | Message | undefined;
}

/** `passwords.rs` `PasswordRule`. */
export class PasswordRule {
  #min: number;
  #max: number | undefined;
  #letters = false;
  #mixedCase = false;
  #numbers = false;
  #symbols = false;

  private constructor(min: number) {
    this.#min = min === 0 ? 1 : min;
  }

  static min(min: number): PasswordRule {
    return new PasswordRule(min);
  }

  static default(): PasswordRule {
    return PasswordRule.min(8);
  }

  max(max: number): this { this.#max = max; return this; }
  letters(): this { this.#letters = true; return this; }
  mixedCase(): this { this.#mixedCase = true; return this; }
  numbers(): this { this.#numbers = true; return this; }
  symbols(): this { this.#symbols = true; return this; }

  /** `PasswordRule::message`: the rule, with a message attached. */
  message(message: string): Rule {
    return Rule.fromPassword(this).message(message);
  }

  failures(field: Field): Message[] {
    const password = field.value;
    if (typeof password !== "string") return [Message.rule("string").impliedByType()];
    const length = [...password].length;
    const failures: Message[] = [];
    if (length < this.#min) failures.push(Message.rule("min_length").with("min", String(this.#min)));
    if (this.#max !== undefined && length > this.#max) {
      failures.push(Message.rule("max_length").with("max", String(this.#max)));
    }
    const patterns: Array<[boolean, RegExp, string]> = [
      [this.#mixedCase, /(\p{Ll}+.*\p{Lu})|(\p{Lu}+.*\p{Ll})/u, "password_mixed_case"],
      [this.#letters, /\p{L}/u, "password_letters"],
      [this.#symbols, /\p{Z}|\p{S}|\p{P}/u, "password_symbols"],
      [this.#numbers, /\p{N}/u, "password_numbers"],
    ];
    for (const [required, pattern, rule] of patterns) {
      if (required && !pattern.test(password)) failures.push(Message.rule(rule));
    }
    return failures;
  }
}

let defaultPassword = PasswordRule.default();

/** Configures the application's password rule, which `Rule.password()` checks (Rust resolves it from the container). */
export function setDefaultPasswordRule(rule: PasswordRule): void {
  defaultPassword = rule;
}

type Kind =
  | { t: "bail" }
  | { t: "custom"; rule: ValidationRule }
  | { t: "required" } | { t: "filled" } | { t: "present" } | { t: "missing" } | { t: "prohibited" }
  | { t: "accepted" } | { t: "declined" }
  | { t: "prohibits"; others: string[] }
  | { t: "required_if" | "accepted_if" | "declined_if" | "present_if" | "missing_if" | "prohibited_if"
      | "required_unless" | "present_unless" | "missing_unless" | "prohibited_unless"; other: string; value: InputValue }
  | { t: "required_if_accepted" | "required_if_declined" | "prohibited_if_accepted" | "prohibited_if_declined"
      | "same" | "different" | "gt" | "gte" | "lt" | "lte"
      | "date_equals" | "after" | "after_or_equal" | "before" | "before_or_equal"; other: string }
  | { t: "required_with" | "required_with_all" | "required_without" | "required_without_all"
      | "present_with" | "present_with_all" | "missing_with" | "missing_with_all"; others: string[] }
  | { t: "string" | "string_type" | "password_type" | "ascii" | "alpha" | "alpha_num" | "alpha_dash" | "lowercase"
      | "uppercase" | "email" | "hex_color" | "ip" | "ipv4" | "ipv6" | "mac_address" | "json" | "ulid" | "base64"
      | "confirmed" | "current_password" | "date" | "datetime" | "timezone" | "after_today" | "today_or_after"
      | "before_today" | "today_or_before" | "list" | "distinct" | "file" | "image" }
  | { t: "from_type"; inner: Kind }
  | { t: "min_length" | "max_length" | "digits" | "min_digits" | "max_digits" | "min_items" | "max_items"
      | "min_kilobytes" | "max_kilobytes"; n: number }
  | { t: "digits_between" | "decimal_between"; min: number; max: number }
  | { t: "decimal"; places: number }
  | { t: "url"; schemes: string[] }
  | { t: "uuid"; version: number | undefined }
  | { t: "regex" | "not_regex"; pattern: RegExp; source: string }
  | { t: "one_of" | "not_one_of" | "starts_with" | "doesnt_start_with" | "ends_with" | "doesnt_end_with"
      | "allowed_keys" | "required_keys" | "mimes" | "extensions"; values: string[] }
  | { t: "strong_password"; rule: PasswordRule | undefined }
  | { t: "database"; rule: DatabaseRule }
  | { t: "min_value" | "max_value" | "multiple_of"; n: Num }
  | { t: "between"; min: Num; max: Num }
  | { t: "date_format"; formats: string[] }
  | { t: "contains" | "doesnt_contain"; values: InputValue[] };

const TYPE_RULES = new Set<Kind["t"]>([
  "string", "string_type", "password_type", "uuid", "ulid", "ip", "ipv4", "ipv6", "date", "datetime", "list",
  "file", "image", "mimes", "extensions",
]);

const IMPLICIT = new Set<Kind["t"]>([
  "required", "required_if", "required_with", "filled", "present", "missing", "accepted", "declined", "accepted_if",
  "declined_if", "present_if", "present_unless", "missing_if", "missing_unless", "required_unless",
  "required_with_all", "required_without", "required_without_all", "present_with", "present_with_all", "missing_with",
  "missing_with_all", "required_if_accepted", "required_if_declined",
]);

/** `Rule::finite_number`: a rule argument that must be a finite number. */
function finite(value: number | bigint | Num): Num {
  if (typeof value === "number" && !Number.isFinite(value)) throw new RangeError("expected a finite numeric literal");
  return Num.from(value);
}

function strings(values: Iterable<string>): string[] {
  return [...values];
}

/**
 * `rules.rs` `Rule`: a built-in or custom input validation rule. Build rules with the
 * constructors, such as `Rule.required()` and `Rule.maxLength(255)`. Each `#[validate(..)]`
 * attribute has a constructor of the same name in `camelCase`.
 */
export class Rule {
  readonly kind: Kind;
  #message: string | undefined;

  private constructor(kind: Kind, message?: string) {
    this.kind = kind;
    this.#message = message;
  }

  /** `Rule::message`: replaces the message this rule reports when it fails. */
  message(message: string): Rule {
    return new Rule(this.kind, message);
  }

  get messageText(): string | undefined {
    return this.#message;
  }

  static bail(): Rule { return new Rule({ t: "bail" }); }
  static required(): Rule { return new Rule({ t: "required" }); }
  static filled(): Rule { return new Rule({ t: "filled" }); }
  static present(): Rule { return new Rule({ t: "present" }); }
  static missing(): Rule { return new Rule({ t: "missing" }); }
  static prohibited(): Rule { return new Rule({ t: "prohibited" }); }
  static accepted(): Rule { return new Rule({ t: "accepted" }); }
  static declined(): Rule { return new Rule({ t: "declined" }); }
  static prohibits(values: Iterable<string>): Rule { return new Rule({ t: "prohibits", others: strings(values) }); }

  static requiredIf(field: string, value: InputValue): Rule { return new Rule({ t: "required_if", other: field, value }); }
  static requiredUnless(field: string, value: InputValue): Rule { return new Rule({ t: "required_unless", other: field, value }); }
  static prohibitedIf(field: string, value: InputValue): Rule { return new Rule({ t: "prohibited_if", other: field, value }); }
  static prohibitedUnless(field: string, value: InputValue): Rule { return new Rule({ t: "prohibited_unless", other: field, value }); }
  static acceptedIf(field: string, value: InputValue): Rule { return new Rule({ t: "accepted_if", other: field, value }); }
  static declinedIf(field: string, value: InputValue): Rule { return new Rule({ t: "declined_if", other: field, value }); }
  static presentIf(field: string, value: InputValue): Rule { return new Rule({ t: "present_if", other: field, value }); }
  static presentUnless(field: string, value: InputValue): Rule { return new Rule({ t: "present_unless", other: field, value }); }
  static missingIf(field: string, value: InputValue): Rule { return new Rule({ t: "missing_if", other: field, value }); }
  static missingUnless(field: string, value: InputValue): Rule { return new Rule({ t: "missing_unless", other: field, value }); }
  static requiredIfAccepted(field: string): Rule { return new Rule({ t: "required_if_accepted", other: field }); }
  static requiredIfDeclined(field: string): Rule { return new Rule({ t: "required_if_declined", other: field }); }
  static prohibitedIfAccepted(field: string): Rule { return new Rule({ t: "prohibited_if_accepted", other: field }); }
  static prohibitedIfDeclined(field: string): Rule { return new Rule({ t: "prohibited_if_declined", other: field }); }
  static requiredWith(fields: Iterable<string>): Rule { return new Rule({ t: "required_with", others: strings(fields) }); }
  static requiredWithAll(fields: Iterable<string>): Rule { return new Rule({ t: "required_with_all", others: strings(fields) }); }
  static requiredWithout(fields: Iterable<string>): Rule { return new Rule({ t: "required_without", others: strings(fields) }); }
  static requiredWithoutAll(fields: Iterable<string>): Rule { return new Rule({ t: "required_without_all", others: strings(fields) }); }
  static presentWith(fields: Iterable<string>): Rule { return new Rule({ t: "present_with", others: strings(fields) }); }
  static presentWithAll(fields: Iterable<string>): Rule { return new Rule({ t: "present_with_all", others: strings(fields) }); }
  static missingWith(fields: Iterable<string>): Rule { return new Rule({ t: "missing_with", others: strings(fields) }); }
  static missingWithAll(fields: Iterable<string>): Rule { return new Rule({ t: "missing_with_all", others: strings(fields) }); }

  static string(): Rule { return new Rule({ t: "string" }); }
  /** The type check the derive gives a `String` field without a `string` rule (`Rule::__string_type`). */
  static stringType(): Rule { return new Rule({ t: "string_type" }); }
  static passwordType(): Rule { return new Rule({ t: "password_type" }); }
  static minLength(n: number): Rule { return new Rule({ t: "min_length", n: count(n) }); }
  static maxLength(n: number): Rule { return new Rule({ t: "max_length", n: count(n) }); }
  static ascii(): Rule { return new Rule({ t: "ascii" }); }
  static alpha(): Rule { return new Rule({ t: "alpha" }); }
  static alphaNum(): Rule { return new Rule({ t: "alpha_num" }); }
  static alphaDash(): Rule { return new Rule({ t: "alpha_dash" }); }
  static lowercase(): Rule { return new Rule({ t: "lowercase" }); }
  static uppercase(): Rule { return new Rule({ t: "uppercase" }); }
  static email(): Rule { return new Rule({ t: "email" }); }
  /** `Rule::url`: a URL with one of these schemes. A bare `url` attribute is `Rule.url(["http", "https"])`. */
  static url(schemes: Iterable<string> = ["http", "https"]): Rule { return new Rule({ t: "url", schemes: strings(schemes) }); }
  static hexColor(): Rule { return new Rule({ t: "hex_color" }); }
  static ip(): Rule { return new Rule({ t: "ip" }); }
  static ipv4(): Rule { return new Rule({ t: "ipv4" }); }
  static ipv6(): Rule { return new Rule({ t: "ipv6" }); }
  static macAddress(): Rule { return new Rule({ t: "mac_address" }); }
  static json(): Rule { return new Rule({ t: "json" }); }
  static uuid(version?: number): Rule { return new Rule({ t: "uuid", version }); }
  static ulid(): Rule { return new Rule({ t: "ulid" }); }
  /** `Rule::regex`: throws {@link RegexError} for a pattern Rust's `regex` crate would reject. */
  static regex(pattern: string | RegExp): Rule {
    return Rule.#pattern("regex", pattern);
  }
  static notRegex(pattern: string | RegExp): Rule {
    return Rule.#pattern("not_regex", pattern);
  }
  static #pattern(t: "regex" | "not_regex", pattern: string | RegExp): Rule {
    const source = typeof pattern === "string" ? pattern : pattern.source;
    return new Rule({ t, pattern: typeof pattern === "string" ? compileRegex(pattern) : pattern, source });
  }
  static base64(): Rule { return new Rule({ t: "base64" }); }
  static digits(n: number): Rule { return new Rule({ t: "digits", n: count(n) }); }
  static digitsBetween(min: number, max: number): Rule { return new Rule({ t: "digits_between", min: count(min), max: count(max) }); }
  static minDigits(n: number): Rule { return new Rule({ t: "min_digits", n: count(n) }); }
  static maxDigits(n: number): Rule { return new Rule({ t: "max_digits", n: count(n) }); }
  static oneOf(values: Iterable<string>): Rule { return new Rule({ t: "one_of", values: strings(values) }); }
  static notOneOf(values: Iterable<string>): Rule { return new Rule({ t: "not_one_of", values: strings(values) }); }
  static startsWith(values: Iterable<string>): Rule { return new Rule({ t: "starts_with", values: strings(values) }); }
  static doesntStartWith(values: Iterable<string>): Rule { return new Rule({ t: "doesnt_start_with", values: strings(values) }); }
  static endsWith(values: Iterable<string>): Rule { return new Rule({ t: "ends_with", values: strings(values) }); }
  static doesntEndWith(values: Iterable<string>): Rule { return new Rule({ t: "doesnt_end_with", values: strings(values) }); }
  static same(field: string): Rule { return new Rule({ t: "same", other: field }); }
  static different(field: string): Rule { return new Rule({ t: "different", other: field }); }
  static confirmed(): Rule { return new Rule({ t: "confirmed" }); }
  static currentPassword(): Rule { return new Rule({ t: "current_password" }); }
  /** `Rule::password`: checks the application's {@link PasswordRule}. */
  static password(): Rule { return new Rule({ t: "strong_password", rule: undefined }); }
  static fromPassword(rule: PasswordRule): Rule { return new Rule({ t: "strong_password", rule }); }

  static minValue(n: number | bigint | Num): Rule { return new Rule({ t: "min_value", n: finite(n) }); }
  static maxValue(n: number | bigint | Num): Rule { return new Rule({ t: "max_value", n: finite(n) }); }
  static between(min: number | bigint | Num, max: number | bigint | Num): Rule {
    return new Rule({ t: "between", min: finite(min), max: finite(max) });
  }
  static gt(field: string): Rule { return new Rule({ t: "gt", other: field }); }
  static gte(field: string): Rule { return new Rule({ t: "gte", other: field }); }
  static lt(field: string): Rule { return new Rule({ t: "lt", other: field }); }
  static lte(field: string): Rule { return new Rule({ t: "lte", other: field }); }
  static decimal(places: number): Rule { return new Rule({ t: "decimal", places: count(places) }); }
  /** `Rule::decimal_between`: `decimal(2, 4)`. */
  static decimalBetween(min: number, max: number): Rule { return new Rule({ t: "decimal_between", min: count(min), max: count(max) }); }
  static multipleOf(n: number | bigint | Num): Rule { return new Rule({ t: "multiple_of", n: finite(n) }); }

  static date(): Rule { return new Rule({ t: "date" }); }
  static datetime(): Rule { return new Rule({ t: "datetime" }); }
  static timezone(): Rule { return new Rule({ t: "timezone" }); }
  /** `Rule::date_format`: throws for a format that can never match a complete date or time. */
  static dateFormat(formats: Iterable<string>): Rule {
    const list = strings(formats);
    for (const format of list) checkDateFormat(format);
    return new Rule({ t: "date_format", formats: list });
  }
  static dateEquals(field: string): Rule { return new Rule({ t: "date_equals", other: field }); }
  static after(field: string): Rule { return new Rule({ t: "after", other: field }); }
  static afterOrEqual(field: string): Rule { return new Rule({ t: "after_or_equal", other: field }); }
  static afterToday(): Rule { return new Rule({ t: "after_today" }); }
  static todayOrAfter(): Rule { return new Rule({ t: "today_or_after" }); }
  static beforeToday(): Rule { return new Rule({ t: "before_today" }); }
  static todayOrBefore(): Rule { return new Rule({ t: "today_or_before" }); }
  static before(field: string): Rule { return new Rule({ t: "before", other: field }); }
  static beforeOrEqual(field: string): Rule { return new Rule({ t: "before_or_equal", other: field }); }

  static minItems(n: number): Rule { return new Rule({ t: "min_items", n: count(n) }); }
  static maxItems(n: number): Rule { return new Rule({ t: "max_items", n: count(n) }); }
  static list(): Rule { return new Rule({ t: "list" }); }
  static allowedKeys(keys: Iterable<string>): Rule { return new Rule({ t: "allowed_keys", values: strings(keys) }); }
  static requiredKeys(keys: Iterable<string>): Rule { return new Rule({ t: "required_keys", values: strings(keys) }); }
  static contains(values: Iterable<InputValue>): Rule { return new Rule({ t: "contains", values: [...values] }); }
  static doesntContain(values: Iterable<InputValue>): Rule { return new Rule({ t: "doesnt_contain", values: [...values] }); }
  static distinct(): Rule { return new Rule({ t: "distinct" }); }

  static file(): Rule { return new Rule({ t: "file" }); }
  static image(): Rule { return new Rule({ t: "image" }); }
  static mimes(types: Iterable<string>): Rule { return new Rule({ t: "mimes", values: strings(types) }); }
  static extensions(list: Iterable<string>): Rule { return new Rule({ t: "extensions", values: strings(list) }); }
  static minKilobytes(n: number): Rule { return new Rule({ t: "min_kilobytes", n: count(n) }); }
  static maxKilobytes(n: number): Rule { return new Rule({ t: "max_kilobytes", n: count(n) }); }

  /** `Rule::custom`. */
  static custom(rule: ValidationRule): Rule { return new Rule({ t: "custom", rule }); }
  static database(rule: DatabaseRule): Rule { return new Rule({ t: "database", rule }); }

  /** `Rule::__implied_by_type`: the rule a field's type implies; the field's `invalid` message words it. */
  impliedByType(): Rule { return new Rule({ t: "from_type", inner: this.kind }, this.#message); }

  get isBail(): boolean { return this.kind.t === "bail"; }
  get isConfirmed(): boolean { return this.kind.t === "confirmed"; }
  get isPassword(): boolean {
    return ["password_type", "strong_password", "current_password"].includes(this.kind.t);
  }
  get isFormatOrType(): boolean {
    let kind = this.kind;
    while (kind.t === "from_type") kind = kind.inner;
    return TYPE_RULES.has(kind.t);
  }
  get queriesDatabase(): boolean { return this.kind.t === "database"; }
  get implicit(): boolean {
    let kind = this.kind;
    while (kind.t === "from_type") kind = kind.inner;
    if (kind.t === "custom") return kind.rule.implicit === true;
    return IMPLICIT.has(kind.t);
  }
  get stopsOnFailure(): boolean { return this.kind.t !== "custom" && this.implicit; }

  /**
   * The messages of the field's failures: one for most rules, and one per missed requirement
   * for a password's strength unless a custom message is attached.
   */
  async failures(base: Field): Promise<string[]> {
    const field = base.with({ messageOverride: this.#message ?? base.messageOverride });
    let kind = this.kind;
    if (kind.t === "strong_password") {
      const failures = (kind.rule ?? defaultPassword).failures(field);
      if (field.messageOverride !== undefined) {
        const [first, ...extra] = failures;
        if (first === undefined) return [];
        for (const more of extra) first.extendReplacements(more);
        return [field.message(first)];
      }
      return failures.map((failure) => field.message(failure));
    }
    const result = await this.#validate(kind, field);
    if (result instanceof RuleError) return [result.message];
    return [];
  }

  async #validate(kind: Kind, field: Field): Promise<RuleError | undefined> {
    if (kind.t === "custom") {
      const out = await kind.rule.validate(field);
      return out instanceof RuleError ? out : undefined;
    }
    if (kind.t === "from_type") return this.#validate(kind.inner, field.with({ fromType: true }));
    const failure = await runKind(kind, field);
    return failure === undefined ? undefined : RuleError.invalid(field.message(failure));
  }
}

function count(n: number): number {
  if (!Number.isInteger(n) || n < 0) throw new RangeError("expected a non-negative whole number");
  return n;
}

const ordering = {
  gt: (o: number) => o > 0, gte: (o: number) => o >= 0, lt: (o: number) => o < 0, lte: (o: number) => o <= 0,
  eq: (o: number) => o === 0,
};

/** `rules.rs:Kind::validate`. */
async function runKind(kind: Kind, field: Field): Promise<Message | undefined> {
  switch (kind.t) {
    case "bail": return undefined;
    case "custom": case "from_type": case "strong_password": return undefined;
    case "required": return check.expect(field, "required", check.filled);
    case "filled": return check.filledWhenPresent(field);
    case "present": return check.expect(field, "present", check.present);
    case "missing": return check.expect(field, "missing", check.missing);
    case "prohibited": return check.expect(field, "prohibited", check.empty);
    case "accepted": return check.expect(field, "accepted", check.accepted);
    case "declined": return check.expect(field, "declined", check.declined);
    case "prohibits": return check.prohibits(field, kind.others);
    case "required_if": return check.requiredIf(field, kind.other, kind.value);
    case "accepted_if": return check.ifEquals(field, "accepted_if", kind.other, kind.value, check.accepted);
    case "declined_if": return check.ifEquals(field, "declined_if", kind.other, kind.value, check.declined);
    case "present_if": return check.ifEquals(field, "present_if", kind.other, kind.value, check.present);
    case "missing_if": return check.ifEquals(field, "missing_if", kind.other, kind.value, check.missing);
    case "prohibited_if": return check.ifEquals(field, "prohibited_if", kind.other, kind.value, check.empty);
    case "required_unless": return check.unlessEquals(field, "required_unless", "values", kind.other, kind.value, check.filled);
    case "present_unless": return check.unlessEquals(field, "present_unless", "value", kind.other, kind.value, check.present);
    case "missing_unless": return check.unlessEquals(field, "missing_unless", "value", kind.other, kind.value, check.missing);
    case "prohibited_unless": return check.unlessEquals(field, "prohibited_unless", "values", kind.other, kind.value, check.empty);
    case "required_if_accepted": return check.whenOther(field, "required_if_accepted", kind.other, check.decodedAccepted, check.filled);
    case "required_if_declined": return check.whenOther(field, "required_if_declined", kind.other, check.decodedDeclined, check.filled);
    case "prohibited_if_accepted": return check.whenOther(field, "prohibited_if_accepted", kind.other, check.decodedAccepted, check.empty);
    case "prohibited_if_declined": return check.whenOther(field, "prohibited_if_declined", kind.other, check.decodedDeclined, check.empty);
    case "required_with": return check.withOthers(field, "required_with", kind.others, check.anyFilled, check.filled);
    case "required_with_all": return check.withOthers(field, "required_with_all", kind.others, check.allFilled, check.filled);
    case "required_without": return check.withOthers(field, "required_without", kind.others, check.anyEmpty, check.filled);
    case "required_without_all": return check.withOthers(field, "required_without_all", kind.others, check.allEmpty, check.filled);
    case "present_with": return check.withOthers(field, "present_with", kind.others, check.anyPresent, check.present);
    case "present_with_all": return check.withOthers(field, "present_with_all", kind.others, check.allPresent, check.present);
    case "missing_with": return check.withOthers(field, "missing_with", kind.others, check.anyPresent, check.missing);
    case "missing_with_all": return check.withOthers(field, "missing_with_all", kind.others, check.allPresent, check.missing);

    case "string": return typeof field.value === "string" ? undefined : Message.rule("string");
    case "string_type": return check.stringType(field)?.impliedByType();
    case "password_type": return (check.stringType(field) ?? check.password(field))?.impliedByType();
    case "min_length": return check.minLength(field, kind.n);
    case "max_length": return check.maxLength(field, kind.n);
    case "ascii": return check.string(field, "ascii", textFns.ascii);
    case "alpha": return check.string(field, "alpha", textFns.alpha);
    case "alpha_num": return check.stringOrNumber(field, "alpha_num", textFns.alphaNum);
    case "alpha_dash": return check.stringOrNumber(field, "alpha_dash", textFns.alphaDash);
    case "lowercase": return check.string(field, "lowercase", textFns.lowercase);
    case "uppercase": return check.string(field, "uppercase", textFns.uppercase);
    case "email": return check.string(field, "email", textFns.validEmail);
    case "url": return check.string(field, "url", (s) => textFns.validUrl(s, kind.schemes));
    case "hex_color": return check.string(field, "hex_color", textFns.hexColor);
    case "ip": return check.string(field, "ip", textFns.ip);
    case "ipv4": return check.string(field, "ipv4", textFns.ipv4);
    case "ipv6": return check.string(field, "ipv6", textFns.ipv6);
    case "mac_address": return check.string(field, "mac_address", textFns.macAddress);
    case "json": return check.json(field);
    case "uuid": return check.string(field, "uuid", (s) => textFns.validUuid(s, kind.version));
    case "ulid": return check.string(field, "ulid", textFns.ulid);
    case "regex": return check.stringOrNumber(field, "regex", (s) => kind.pattern.test(s));
    case "not_regex": return check.stringOrNumber(field, "not_regex", (s) => !kind.pattern.test(s));
    case "base64": return check.string(field, "base64", textFns.base64);
    case "digits": return check.digits(field, kind.n);
    case "digits_between": return check.digitsBetween(field, kind.min, kind.max);
    case "min_digits": return check.minDigits(field, kind.n);
    case "max_digits": return check.maxDigits(field, kind.n);
    case "one_of": return check.oneOf(field, kind.values);
    case "not_one_of": return check.notOneOf(field, kind.values);
    case "starts_with": return check.prefix(field, "starts_with", kind.values, true);
    case "doesnt_start_with": return check.prefix(field, "doesnt_start_with", kind.values, false);
    case "ends_with": return check.suffix(field, "ends_with", kind.values, true);
    case "doesnt_end_with": return check.suffix(field, "doesnt_end_with", kind.values, false);
    case "same": return check.same(field, kind.other);
    case "different": return check.different(field, kind.other);
    case "confirmed": return check.confirmed(field);
    case "current_password":
      throw new Error("the `current_password` rule needs the authentication layer, which this port does not have");
    case "database": return kind.rule.check(field);

    case "min_value": return check.minValue(field, kind.n);
    case "max_value": return check.maxValue(field, kind.n);
    case "between": return check.between(field, kind.min, kind.max);
    case "gt": return check.compare(field, kind.other, "gt", ordering.gt);
    case "gte": return check.compare(field, kind.other, "gte", ordering.gte);
    case "lt": return check.compare(field, kind.other, "lt", ordering.lt);
    case "lte": return check.compare(field, kind.other, "lte", ordering.lte);
    case "decimal": return check.decimalRule(field, kind.places, undefined);
    case "decimal_between": return check.decimalRule(field, kind.min, kind.max);
    case "multiple_of": return check.multipleOf(field, kind.n);

    case "date": return check.date(field);
    case "datetime": return check.datetime(field);
    case "timezone": return check.timezone(field);
    case "date_format": return check.dateFormat(field, kind.formats);
    case "date_equals": return check.compareDate(field, kind.other, "date_equals", ordering.eq);
    case "after": return check.compareDate(field, kind.other, "after", ordering.gt);
    case "after_or_equal": return check.compareDate(field, kind.other, "after_or_equal", ordering.gte);
    case "after_today": return check.againstToday(field, "after_today", ordering.gt);
    case "today_or_after": return check.againstToday(field, "today_or_after", ordering.gte);
    case "before_today": return check.againstToday(field, "before_today", ordering.lt);
    case "today_or_before": return check.againstToday(field, "today_or_before", ordering.lte);
    case "before": return check.compareDate(field, kind.other, "before", ordering.lt);
    case "before_or_equal": return check.compareDate(field, kind.other, "before_or_equal", ordering.lte);

    case "min_items": return check.minItems(field, kind.n);
    case "max_items": return check.maxItems(field, kind.n);
    case "list": return check.list(field);
    case "allowed_keys": return check.allowedKeys(field, kind.values);
    case "required_keys": return check.requiredKeys(field, kind.values);
    case "contains": return check.contains(field, kind.values);
    case "doesnt_contain": return check.doesntContain(field, kind.values);
    case "distinct": return check.distinct(field);

    case "file": return check.file(field);
    case "image": return check.image(field);
    case "mimes": return check.mimes(field, kind.values);
    case "extensions": return check.extensions(field, kind.values);
    case "min_kilobytes": return check.minKilobytes(field, kind.n);
    case "max_kilobytes": return check.maxKilobytes(field, kind.n);
  }
}

import * as textFns from "./text.ts";

/** `builtins.rs:check_date_format`: a format must be a complete date or a time with an hour. */
export function checkDateFormat(format: string): void {
  if (format === "") throw new RangeError("expected `date_format(\"%Y-%m-%d\", ...)`");
  // A format's directives must be known, and it must be able to produce a complete date or time:
  // probing with a sample for each shape finds a format no text can match.
  const samples = ["2024-03-05T14:07:09", "2024-03-05", "14:07:09"];
  const known = /%[%YymdeHIMSpbhBaAjFTRzZ]/g;
  const stripped = format.replace(known, "");
  if (stripped.includes("%")) throw new RangeError(`unknown or incomplete date format directive in \`${format}\``);
  const complete = formatShapeIsComplete(format);
  if (!complete) throw new RangeError(`\`${format}\` can't match a complete date or a time with an hour`);
  void samples;
}

function formatShapeIsComplete(format: string): boolean {
  // Expand composites, then look at which components the format reads.
  const expanded = format.replaceAll("%F", "%Y-%m-%d").replaceAll("%T", "%H:%M:%S").replaceAll("%R", "%H:%M");
  const has = (letters: string): boolean => [...letters].some((l) => expanded.includes(`%${l}`));
  const hasYear = has("Yy");
  const hasMonth = has("mbhB");
  const hasDay = has("de");
  const hasYday = has("j");
  const hasWeekday = has("aA");
  const hasDate = hasYear || hasMonth || hasDay || hasYday || hasWeekday;
  const hasHour = has("HI");
  if (!hasDate) return hasHour && (!expanded.includes("%I") || expanded.includes("%p"));
  if (!hasYear) return false;
  return (hasMonth && hasDay) || (hasYday && !hasMonth && !hasDay);
}

export { RegexError, formatted, rawScalarText };
