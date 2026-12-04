import { Context } from "../foundation/context.ts";
import { expectsJson, HttpError, json, RENDER_ERROR, type RendersItself } from "../http/response.ts";
import { NO_INPUT } from "../http/state.ts";
import { webBag } from "../session/bag.ts";
import { back } from "../session/request.ts";
import { Session } from "../session/session.ts";

/** `mod.rs` `MAX_FAILED_FIELDS` (`invalid_input.rs:16`). */
export const MAX_FAILED_FIELDS = 1_000;

/**
 * `invalid_input.rs` `InvalidInput`: field errors for invalid input, with messages keyed by
 * field path, such as `user.email`, in the order they were added.
 *
 * As a JSON response it is a `422` with `{"message": ..., "errors": {...}}` (see
 * `./request.ts`). `toJSON` writes only the messages, keyed by field (`#[serde(transparent)]`).
 */
export class InvalidInput {
  readonly #errors = new Map<string, string[]>();
  #form: string | undefined;

  /** `InvalidInput::with`: adds a message for a field, for building errors in one expression. */
  with(field: string, message: string): this {
    return this.add(field, message);
  }

  /** `InvalidInput::add`: adds a message for a field, after any messages it already has. */
  add(field: string, message: string): this {
    const messages = this.#errors.get(field);
    if (messages === undefined) this.#errors.set(field, [message]);
    else messages.push(message);
    return this;
  }

  /** `InvalidInput::errors`: the messages by field, in the order they were added. */
  errors(): Record<string, string[]> {
    return Object.fromEntries(this.#errors);
  }

  /** The same messages as a `Map`, which keeps integer-like keys in submission order. */
  entries(): ReadonlyMap<string, readonly string[]> {
    return this.#errors;
  }

  has(field: string): boolean {
    return this.#errors.has(field);
  }

  messages(field: string): readonly string[] | undefined {
    return this.#errors.get(field);
  }

  isEmpty(): boolean {
    return this.#errors.size === 0;
  }

  /** `is_full`: as many fields have failed as validation and typed decoding report. */
  isFull(): boolean {
    return this.#errors.size >= MAX_FAILED_FIELDS;
  }

  /** `InvalidInput::for_form`: names the form the errors belong to, for a page with several forms. */
  forForm(form: string): this {
    this.#form = form;
    return this;
  }

  /** `InvalidInput::form`: `default` unless {@link forForm} named another form. */
  form(): string {
    return this.#form ?? "default";
  }

  get explicitForm(): string | undefined {
    return this.#form;
  }

  clone(): InvalidInput {
    const copy = new InvalidInput();
    for (const [field, messages] of this.#errors) copy.#errors.set(field, [...messages]);
    copy.#form = this.#form;
    return copy;
  }

  /**
   * `Display`: the first message and the number of remaining messages, such as
   * "The name field is required. (and 1 more error)", or "The given data was invalid." when
   * there are no messages.
   */
  toString(): string {
    const all = [...this.#errors.values()].flat();
    const first = all[0];
    if (first === undefined) return "The given data was invalid.";
    const more = all.length - 1;
    if (more === 0) return first;
    if (more === 1) return `${first} (and 1 more error)`;
    return `${first} (and ${more} more errors)`;
  }

  /** `serde(transparent)`: only the messages, keyed by field, in order. */
  toJSON(): Record<string, string[]> {
    return this.errors();
  }
}

/**
 * `rule_error.rs` `RuleError`: the error a custom rule returns, a rejected field
 * (`invalid`) or a check that couldn't run (`failed`).
 */
export class RuleError {
  readonly kind: "invalid" | "failed";
  readonly message: string;
  readonly error: unknown;

  private constructor(kind: "invalid" | "failed", message: string, error?: unknown) {
    this.kind = kind;
    this.message = message;
    this.error = error;
  }

  /**
   * `RuleError::invalid`: rejects the field with `message` as written. Placeholders such as
   * `:attribute` stay as they are, so use `Field.reject` to fill them in.
   */
  static invalid(message: string): RuleError {
    return new RuleError("invalid", message);
  }

  /** `RuleError::Failed`: the check couldn't run, such as when the database is unavailable. */
  static failed(error: unknown): RuleError {
    return new RuleError("failed", "", error);
  }
}

/**
 * `validation_error.rs` `ValidationError`: field errors, or a failure that stopped validation.
 *
 * `invalid` carries the {@link InvalidInput}; `failed` carries the error that stopped
 * validation (a `403` when `authorize` returns `false`, or a check that couldn't run).
 * Thrown from `validate` it renders the standard validation response through the error
 * pipeline; a `failed` one renders as the error it holds.
 */
export class ValidationError extends Error {
  readonly kind: "invalid" | "failed";
  readonly invalidInput: InvalidInput | undefined;
  readonly cause: unknown;

  private constructor(kind: "invalid" | "failed", message: string, invalid?: InvalidInput, cause?: unknown) {
    super(message);
    this.name = "ValidationError";
    this.kind = kind;
    this.invalidInput = invalid;
    this.cause = cause;
  }

  static invalid(errors: InvalidInput): ValidationError {
    return new ValidationError("invalid", errors.toString(), errors);
  }

  static failed(error: unknown): ValidationError {
    return new ValidationError("failed", error instanceof Error ? error.message : String(error), undefined, error);
  }

  /** `From<ValidationError> for Error`: the error a handler's `?` propagates. */
  intoError(): unknown {
    return this.kind === "invalid" ? new InvalidInputError(this.invalidInput!) : this.cause;
  }
}

/**
 * The `422` that `InvalidInput` is as an error (`#[status(422)]`). It is an {@link HttpError}, so
 * the router's response boundary renders it; `renderInvalidInput` (`./request.ts`) is the
 * built-in rendering `invalid_input.rs:render` hooks in.
 */
export class InvalidInputError extends HttpError implements RendersItself {
  readonly input: InvalidInput;

  constructor(input: InvalidInput) {
    super(422, input.toString());
    this.name = "InvalidInputError";
    this.input = input;
  }

  /**
   * `invalid_input.rs:render`: JSON for a request that expects JSON. A browser form with a
   * session is redirected back, with the errors and the old input flashed (`errors/input.rs`
   * leaves out `password`, `password_confirmation`, and `current_password`). Without a session
   * the usual error page is used.
   */
  [RENDER_ERROR](request: Request, api: boolean, status: number): Response | undefined {
    if (status >= 500) return undefined;
    if (expectsJson(request, api)) return json({ message: this.message, errors: this.input }, status);
    if (status !== 422) return undefined;
    const state = Context.current()?.httpState();
    const session = state === undefined ? undefined : webBag(state).session;
    if (!(session instanceof Session)) return undefined;
    const form = this.input.form();
    const existing = session.get("errors");
    const forms: Record<string, unknown> = typeof existing === "object" && existing !== null && !Array.isArray(existing)
      ? { ...existing }
      : {};
    forms[form] = this.input.errors();
    session.flash("errors", forms);
    if (state !== undefined && state.input !== NO_INPUT) {
      const old: Record<string, unknown> = { ...state.input };
      delete old.password;
      delete old.password_confirmation;
      delete old.current_password;
      session.flash("_old_input", old);
    }
    return back();
  }
}

/**
 * `invalid!`: throws a `422` built from `field => message` pairs. A message may be a list. The
 * messages keep their order.
 */
export function invalid(fields: Array<[string, string | string[]]> | Record<string, string | string[]>): never {
  const errors = new InvalidInput();
  const pairs = Array.isArray(fields) ? fields : Object.entries(fields);
  for (const [field, message] of pairs) {
    for (const text of Array.isArray(message) ? message : [message]) errors.add(field, text);
  }
  throw new InvalidInputError(errors);
}
