/**
 * `@laravel-ts/framework/view` — the slice of views mail needs.
 *
 * `view("mail.shipped", data)` reads `resources/views/mail/shipped.html`. `laravel::mail.message`
 * is a framework view, overridable at `resources/views/vendor/laravel/mail/message.html`.
 * The default engine is Jinja-compatible for the mail templates (`extends`, `block`, `import`,
 * `macro`, `call`, `if`, `for`, autoescape). It does not use `eval`.
 *
 * On Workers the engine runs, and the shipped `laravel::` templates render. Opening an application
 * view file fails with a clear error: workerd has no filesystem (`loader.ts`).
 *
 * Mail renders do not read the request session. `csrf_token()` fails with
 * `` `csrf_token()` needs a session ``, and `old(key, default)` returns `default`
 * (`tests/mail.rs` `mail_views_rendered_during_a_web_request_never_read_its_session`).
 * `share()` is application-wide data, which mail views still receive (`message.rs` `view`).
 */

import type { Engine } from "./engine.ts";
import { jinja } from "./jinja.ts";
import { viewLoader } from "./loader.ts";

export type { Engine, RenderOptions, ViewLoader } from "./engine.ts";
export { jinja } from "./jinja.ts";
export { escapeHtml } from "./html.ts";

export class View {
  readonly name: string;
  readonly data: Record<string, unknown>;

  constructor(name: string, data: Record<string, unknown> = {}) {
    this.name = name;
    this.data = data;
  }
}

/** `view(name, data)`. */
export function view(name: string, data: Record<string, unknown> = {}): View {
  return new View(name, data);
}

const sharedData: Record<string, unknown> = {};

/** Data every view receives, including mail (`view::share`). */
export function share(key: string, value: unknown): void {
  sharedData[key] = value;
}

export function shared(): Record<string, unknown> {
  return { ...sharedData };
}

let engine: Engine = jinja;

/** Replace the renderer. The next render uses `next`. */
export function setEngine(next: Engine): void {
  engine = next;
}

export interface MailRenderOptions {
  autoescape: boolean;
  /** True while generating the text body (`message.rs` `Format::TextVersion`). */
  mailText?: boolean;
  basePath: string;
  appName: string;
  appUrl: string;
  logo?: string;
}

/**
 * Render `name` with `data`. Missing application views throw `the view \`name\` isn't found`.
 * On Workers, a name that isn't a shipped `laravel::` view throws before any file is opened.
 */
export function renderTemplate(name: string, data: Record<string, unknown>, options: MailRenderOptions): string {
  const globals: Record<string, unknown> = {
    ...sharedData,
    app_name: options.appName,
    app_url: options.appUrl,
    mail_logo: options.logo ?? null,
    mail_text: options.mailText === true,
    csrf_token: () => {
      throw new Error("`csrf_token()` needs a session");
    },
    old: (_key: string, fallback?: unknown) => fallback,
  };
  return engine.render(name, { ...sharedData, ...data }, viewLoader(options.basePath), {
    autoescape: options.autoescape,
    globals,
  });
}
