import { displayValue as displayInput, snake, type InputValue } from "./input.ts";

export { displayInput as displayValue };

/** `messages.rs` `Presentation`: a field's label and `invalid` message. */
export interface Presentation {
  label?: string | undefined;
  invalid?: string | undefined;
}

export const DEFAULT_PRESENTATION: Presentation = Object.freeze({});

type Template = { kind: "text"; text: string } | { kind: "rule"; rule: string };

const RESERVED = new Set(["attribute", "Attribute", "ATTRIBUTE", "index", "position"]);

/**
 * `messages.rs` `Message`: a validation message template and its placeholder replacements.
 * A replacement value is inserted as written, so placeholders inside it stay as they are.
 */
export class Message {
  readonly template: Template;
  readonly replacements: Array<[string, string]> = [];
  /** Whether a field's type made the check, so the field's `invalid` message words it. */
  fromType = false;

  constructor(template: string | Template) {
    this.template = typeof template === "string" ? { kind: "text", text: template } : template;
  }

  /** `Message::rule`: a built-in rule's message, worded by the application's override or the rule's default. */
  static rule(rule: string): Message {
    return new Message({ kind: "rule", rule });
  }

  static from(message: string | Message): Message {
    return typeof message === "string" ? new Message(message) : message;
  }

  /** `implied_by_type`: a field's type made the check, such as `integer` for a `u32` field. */
  impliedByType(): Message {
    this.fromType = true;
    return this;
  }

  /** `Message::with`. When the same name is added twice, the first value is used. */
  with(name: string, value: string): this {
    this.replacements.push([name, value]);
    return this;
  }

  extendReplacements(other: Message): void {
    this.replacements.push(...other.replacements);
  }

  /** `default_message`. */
  defaultMessage(path: string): string {
    return this.render(path, DEFAULT_PRESENTATION, undefined);
  }

  /**
   * `Message::render`. An `overridden` template wins over the message's own, except for
   * type-prerequisite failures (`fromType`), which use the field's `invalid` message or the
   * default type message instead of a rule-specific message.
   */
  render(path: string, presentation: Presentation, overridden: string | undefined): string {
    const template = this.template;
    let text: string;
    if (template.kind === "text") {
      text = overridden ?? template.text;
    } else if (this.fromType) {
      text = presentation.invalid ?? defaultTemplate(template.rule);
    } else {
      text = overridden
        ?? (template.rule === "invalid" ? presentation.invalid : undefined)
        ?? defaultTemplate(template.rule);
    }
    return renderTemplate(text, path, presentation, this.replacements);
  }
}

function renderTemplate(
  template: string,
  path: string,
  presentation: Presentation,
  replacements: ReadonlyArray<readonly [string, string]>,
): string {
  const attribute = presentation.label ?? displayName(path);
  const index = path.split(".").map((part) => (/^[0-9]+$/.test(part) ? Number(part) : undefined))
    .find((part) => part !== undefined);
  const parameters = new Map<string, string>();
  parameters.set("attribute", attribute);
  parameters.set("Attribute", capitalize(attribute));
  parameters.set("ATTRIBUTE", attribute.toUpperCase());
  if (index !== undefined) {
    parameters.set("index", String(index));
    parameters.set("position", String(index + 1));
  }
  for (const [name, value] of replacements) {
    if (!RESERVED.has(name) && !parameters.has(name)) parameters.set(name, value);
  }
  return replacePlaceholders(template, parameters);
}

/** `messages.rs:replace_placeholders`. */
function replacePlaceholders(template: string, parameters: ReadonlyMap<string, string>): string {
  let output = "";
  let rest = template;
  for (;;) {
    const start = rest.indexOf(":");
    if (start === -1) break;
    output += rest.slice(0, start);
    rest = rest.slice(start + 1);
    const end = rest.search(/[^A-Za-z0-9_]/);
    const stop = end === -1 ? rest.length : end;
    const name = rest.slice(0, stop);
    const value = parameters.get(name);
    output += value !== undefined ? value : `:${name}`;
    rest = rest.slice(stop);
  }
  return output + rest;
}

function capitalize(text: string): string {
  const [first, ...rest] = [...text];
  return first === undefined ? "" : first.toUpperCase() + rest.join("");
}

/** `messages.rs:display_name`. */
export function displayName(path: string): string {
  if (path.split(".").some((segment) => /^[0-9]+$/.test(segment))) return path;
  return snake(path).replaceAll("_", " ");
}

export function displayInputValue(value: InputValue): string {
  return displayInput(value);
}

/** `messages.rs:default`. Verified against the golden catalog in `messages.test.ts`. */
export function defaultTemplate(rule: string): string {
  return DEFAULTS[rule] ?? "The :attribute field is invalid.";
}

const DEFAULTS: Record<string, string> = {
  min_value: "The :attribute field must be at least :min.",
  max_value: "The :attribute field must not be greater than :max.",
  decimal: "The :attribute field must have :decimal decimal places.",
  multiple_of: "The :attribute field must be a multiple of :value.",
  gt: "The :attribute field must be greater than :value.",
  gte: "The :attribute field must be greater than or equal to :value.",
  lt: "The :attribute field must be less than :value.",
  lte: "The :attribute field must be less than or equal to :value.",
  date: "The :attribute field must be a valid date.",
  datetime: "The :attribute field must be a valid date.",
  timezone: "The :attribute field must be a valid timezone.",
  date_format: "The :attribute field must match the format :format.",
  date_equals: "The :attribute field must be a date equal to :date.",
  after: "The :attribute field must be a date after :date.",
  after_or_equal: "The :attribute field must be a date after or equal to :date.",
  after_today: "The :attribute field must be a date after today.",
  today_or_after: "The :attribute field must be a date after or equal to today.",
  before_today: "The :attribute field must be a date before today.",
  today_or_before: "The :attribute field must be a date before or equal to today.",
  before: "The :attribute field must be a date before :date.",
  before_or_equal: "The :attribute field must be a date before or equal to :date.",
  min_length: "The :attribute field must be at least :min characters.",
  filled: "The :attribute field must have a value.",
  present: "The :attribute field must be present.",
  missing: "The :attribute field must be missing.",
  accepted: "The :attribute field must be accepted.",
  declined: "The :attribute field must be declined.",
  ascii: "The :attribute field must only contain single-byte alphanumeric characters and symbols.",
  alpha: "The :attribute field must only contain letters.",
  alpha_dash: "The :attribute field must only contain letters, numbers, dashes, and underscores.",
  alpha_num: "The :attribute field must only contain letters and numbers.",
  lowercase: "The :attribute field must be lowercase.",
  uppercase: "The :attribute field must be uppercase.",
  email: "The :attribute field must be a valid email address.",
  url: "The :attribute field must be a valid URL.",
  hex_color: "The :attribute field must be a valid hexadecimal color.",
  ip: "The :attribute field must be a valid IP address.",
  ipv4: "The :attribute field must be a valid IPv4 address.",
  ipv6: "The :attribute field must be a valid IPv6 address.",
  mac_address: "The :attribute field must be a valid MAC address.",
  json: "The :attribute field must be a valid JSON string.",
  uuid: "The :attribute field must be a valid UUID.",
  ulid: "The :attribute field must be a valid ULID.",
  regex: "The :attribute field format is invalid.",
  not_regex: "The :attribute field format is invalid.",
  base64: "The :attribute field must be a valid Base64 string.",
  digits: "The :attribute field must be :digits digits.",
  min_digits: "The :attribute field must have at least :min digits.",
  max_digits: "The :attribute field must not have more than :max digits.",
  accepted_if: "The :attribute field must be accepted when :other is :value.",
  declined_if: "The :attribute field must be declined when :other is :value.",
  present_if: "The :attribute field must be present when :other is :value.",
  present_unless: "The :attribute field must be present unless :other is :value.",
  missing_if: "The :attribute field must be missing when :other is :value.",
  missing_unless: "The :attribute field must be missing unless :other is :value.",
  required_unless: "The :attribute field is required unless :other is in :values.",
  prohibited_unless: "The :attribute field is prohibited unless :other is in :values.",
  required_with_all: "The :attribute field is required when :values are present.",
  required_without: "The :attribute field is required when :values is not present.",
  required_without_all: "The :attribute field is required when none of :values are present.",
  present_with: "The :attribute field must be present when :values is present.",
  present_with_all: "The :attribute field must be present when :values are present.",
  missing_with: "The :attribute field must be missing when :values is present.",
  missing_with_all: "The :attribute field must be missing when :values are present.",
  prohibits: "The :attribute field prohibits :other from being present.",
  starts_with: "The :attribute field must start with one of the following: :values.",
  ends_with: "The :attribute field must end with one of the following: :values.",
  doesnt_start_with: "The :attribute field must not start with one of the following: :values.",
  doesnt_end_with: "The :attribute field must not end with one of the following: :values.",
  one_of: "The selected :attribute is invalid.",
  not_one_of: "The selected :attribute is invalid.",
  selected: "The selected :attribute is invalid.",
  required_if_accepted: "The :attribute field is required when :other is accepted.",
  required_if_declined: "The :attribute field is required when :other is declined.",
  prohibited_if_accepted: "The :attribute field is prohibited when :other is accepted.",
  prohibited_if_declined: "The :attribute field is prohibited when :other is declined.",
  same: "The :attribute field must match :other.",
  different: "The :attribute field and :other must be different.",
  digits_between: "The :attribute field must be between :min and :max digits.",
  required: "The :attribute field is required.",
  string: "The :attribute field must be a string.",
  max_length: "The :attribute field must not be greater than :max characters.",
  max_bytes: "The :attribute field must not be greater than :max bytes.",
  min_items: "The :attribute field must have at least :min items.",
  max_items: "The :attribute field must not have more than :max items.",
  list: "The :attribute field must be a list.",
  allowed_keys: "The :attribute field must only contain the following keys: :values.",
  required_keys: "The :attribute field must contain entries for: :values.",
  contains: "The :attribute field is missing a required value.",
  doesnt_contain: "The :attribute field must not contain any of the following: :values.",
  distinct: "The :attribute field has a duplicate value.",
  required_if: "The :attribute field is required when :other is :value.",
  required_with: "The :attribute field is required when :values is present.",
  prohibited_if: "The :attribute field is prohibited when :other is :value.",
  confirmed: "The :attribute field confirmation does not match.",
  current_password: "The password is incorrect.",
  password_letters: "The :attribute field must contain at least one letter.",
  password_mixed_case: "The :attribute field must contain at least one uppercase and one lowercase letter.",
  password_numbers: "The :attribute field must contain at least one number.",
  password_symbols: "The :attribute field must contain at least one symbol.",
  unique: "The :attribute has already been taken.",
  exists: "The selected :attribute is invalid.",
  array: "The :attribute field must be an array.",
  integer: "The :attribute field must be an integer.",
  between: "The :attribute field must be between :min and :max.",
  numeric: "The :attribute field must be a number.",
  finite: "The :attribute field must be a finite number.",
  boolean: "The :attribute field must be true or false.",
  character: "The :attribute field must be a single character.",
  prohibited: "The :attribute field is prohibited.",
  file: "The :attribute field must be a file.",
  image: "The :attribute field must be an image.",
  mimes: "The :attribute field must be a file of type: :values.",
  extensions: "The :attribute field must have one of the following extensions: :values.",
  min_kilobytes: "The :attribute field must be at least :min kilobytes.",
  max_kilobytes: "The :attribute field must not be greater than :max kilobytes.",
};
