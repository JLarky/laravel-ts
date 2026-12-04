/**
 * A pluggable view engine. The default engine speaks the Jinja subset mail templates use
 * (`extends` / `block`, `import` / `macro` / `call`, `if` / `for`, autoescape).
 *
 * Workers forbid `eval` / `new Function`. This engine is an interpreter, so it does not need them.
 */

export interface ViewLoader {
  /** Template source for `name`, or undefined when it isn't found. */
  load(name: string): string | undefined;
}

export interface RenderOptions {
  /** Escape `{{ }}` values. Text bodies turn this off (`message.rs` `Format::PlainText`). */
  autoescape: boolean;
  globals: Record<string, unknown>;
}

export interface Engine {
  render(name: string, data: Record<string, unknown>, loader: ViewLoader, options: RenderOptions): string;
}
