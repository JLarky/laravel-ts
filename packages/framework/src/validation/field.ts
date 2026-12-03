import {
  childPath,
  has,
  rawFilled,
  type InputObject,
  type InputValue,
} from "./input.ts";
import { Message, displayName, type Presentation } from "./messages.ts";
import { RuleError } from "./errors.ts";

/** `typed.rs` `DecodeFailure`: how a field failed to decode, which decides the rules that still run on it. */
export type DecodeFailure = "missing-or-null" | "type-mismatch";

/** What a {@link Field} needs from the `Rules` that declare it (`mod.rs` `Rules::submitted_at`, `label_for`). */
export interface FieldRules {
  submittedAt(object: InputObject, path: string): InputValue | undefined;
  labelFor(path: string): string | undefined;
}

export interface FieldInit {
  name: string;
  value: InputValue | undefined;
  input: InputObject;
  object: InputObject;
  key: string | undefined;
  scope: string;
  parentSegments: readonly string[];
  rules: FieldRules;
  presentation: Presentation;
  request: unknown;
  messageOverride: string | undefined;
  fromType: boolean;
  failedPaths: ReadonlyMap<string, DecodeFailure>;
}

/**
 * `mod.rs` `Field`: a submitted field passed to a validation rule.
 *
 * A field inside a list uses its submitted keys in its path, such as `users.2.name`. `input`
 * holds the whole input, so a rule can compare the field with other fields. The Rust field also
 * carries a live decoded value; this port validates the submitted value, so `value` is the one
 * source (`undefined` is `Decoded::Missing`, `null` is `Decoded::Null`).
 */
export class Field {
  /** The field's dotted path, such as `address.city`. */
  readonly name: string;
  /** The submitted value, or `undefined` when the input doesn't have the field. */
  readonly value: InputValue | undefined;
  /** The complete input, including fields outside the current list or map entry. */
  readonly input: InputObject;
  readonly object: InputObject;
  readonly key: string | undefined;
  readonly scope: string;
  readonly parentSegments: readonly string[];
  readonly rules: FieldRules;
  readonly presentation: Presentation;
  /** The request being validated, for rules that read the logged-in user or the route. */
  readonly requestContext: unknown;
  readonly messageOverride: string | undefined;
  readonly fromType: boolean;
  readonly failedPaths: ReadonlyMap<string, DecodeFailure>;

  constructor(init: FieldInit) {
    this.name = init.name;
    this.value = init.value;
    this.input = init.input;
    this.object = init.object;
    this.key = init.key;
    this.scope = init.scope;
    this.parentSegments = init.parentSegments;
    this.rules = init.rules;
    this.presentation = init.presentation;
    this.requestContext = init.request;
    this.messageOverride = init.messageOverride;
    this.fromType = init.fromType;
    this.failedPaths = init.failedPaths;
  }

  with(changes: Partial<FieldInit>): Field {
    return new Field({
      name: this.name,
      value: this.value,
      input: this.input,
      object: this.object,
      key: this.key,
      scope: this.scope,
      parentSegments: this.parentSegments,
      rules: this.rules,
      presentation: this.presentation,
      request: this.requestContext,
      messageOverride: this.messageOverride,
      fromType: this.fromType,
      failedPaths: this.failedPaths,
      ...changes,
    });
  }

  /**
   * `Field::label`. A field without a label returns its path in words, so `lastName` and
   * `last_name` both return `last name`. A path with a list index keeps its spelling.
   */
  label(): string {
    return this.presentation.label ?? displayName(this.name);
  }

  /** `Field::other_label`: another field's label, resolved relative to the declaring object. */
  otherLabel(name: string): string {
    return this.rules.labelFor(name) ?? displayName(this.qualify(name));
  }

  /**
   * `Field::reject`: an error that rejects this field with a message template. It fills in
   * `:attribute`, `:index` and `:position`; pass a {@link Message} to fill in other
   * placeholders. A message attached to the rule with `Rule.message` replaces this template.
   */
  reject(message: string | Message): RuleError {
    return RuleError.invalid(Message.from(message).render(this.name, this.presentation, this.messageOverride));
  }

  /** `Field::message`: renders a built-in message, marking it as type-implied when the rule is. */
  message(message: Message): string {
    if (this.fromType) message.impliedByType();
    return message.render(this.name, this.presentation, this.messageOverride);
  }

  /** `Field::get`: another field's submitted value, or `undefined` when it's missing. */
  get(name: string): InputValue | undefined {
    return this.rules.submittedAt(this.object, name);
  }

  confirmation(): InputValue | undefined {
    return this.key === undefined ? undefined : this.get(`${this.key}_confirmation`);
  }

  isPresent(): boolean {
    return this.value !== undefined;
  }

  isFilled(): boolean {
    return this.isPresent() && rawFilled(this.value);
  }

  otherIsPresent(name: string): boolean {
    return this.get(name) !== undefined;
  }

  otherIsFilled(name: string): boolean {
    return this.otherIsPresent(name) && rawFilled(this.get(name));
  }

  qualify(name: string): string {
    return childPath(this.scope, name);
  }

  /** `Field::request`: the request, or an error naming the rule that needs it. */
  request<T = unknown>(rule: string): T {
    if (this.requestContext === undefined) {
      throw new Error(`the \`${rule}\` rule needs the request: validate with \`Valid\` or \`validateRequest()\``);
    }
    return this.requestContext as T;
  }
}

export { has };
