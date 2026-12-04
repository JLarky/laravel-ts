/**
 * Pages authentication sends users to (`laravel-rust-http-0.1.4/src/auth/pages.rs`).
 *
 * Rust marks a handler with `#[laravel::auth::page(..)]` and finds its route later. Here the
 * page is the route pattern, such as `/verify-email/{id}/{hash}`, and {@link Pages.check}
 * requires that pattern to be registered.
 */

export type PageKind = "login" | "home" | "resetPassword" | "verificationNotice" | "verifyEmail";

interface Mark {
  path: string;
  location: string;
}

const ATTRIBUTE: Record<PageKind, string> = {
  login: "#[laravel::auth::page(login)]",
  home: "#[laravel::auth::page(home)]",
  resetPassword: "#[laravel::auth::page(reset_password)]",
  verificationNotice: "#[laravel::auth::page(verification_notice)]",
  verifyEmail: "#[laravel::auth::page(verify_email)]",
};

const PARAMETERS: Record<PageKind, { names: readonly string[]; example: string }> = {
  login: { names: [], example: "" },
  home: { names: [], example: "" },
  verificationNotice: { names: [], example: "" },
  resetPassword: { names: ["token"], example: "/reset-password/{token}" },
  verifyEmail: { names: ["id", "hash"], example: "/verify-email/{id}/{hash}" },
};

export class Pages {
  login: Mark | undefined;
  home: Mark | undefined;
  resetPassword: Mark | undefined;
  verificationNotice: Mark | undefined;
  verifyEmail: Mark | undefined;
  readonly conflicts: string[] = [];

  /** The path a redirect opens, or `undefined` when the page was not marked. */
  path(kind: PageKind): string | undefined {
    return this.mark(kind)?.path;
  }

  mark(kind: PageKind): Mark | undefined {
    switch (kind) {
      case "login": return this.login;
      case "home": return this.home;
      case "resetPassword": return this.resetPassword;
      case "verificationNotice": return this.verificationNotice;
      case "verifyEmail": return this.verifyEmail;
    }
  }

  /**
   * Record a page. A second path for the same kind is a startup conflict
   * (`pages.rs` `Marks::mark`). Marking the same path again is a no-op.
   */
  add(kind: PageKind, path: string, location: string): void {
    const existing = this.mark(kind);
    if (existing !== undefined && existing.path !== path) {
      this.conflicts.push(
        `\`${existing.path}\` at ${existing.location} and \`${path}\` at ${location} are both marked \`${ATTRIBUTE[kind]}\`: mark one page of each kind`,
      );
      return;
    }
    if (existing !== undefined) return;
    const mark = { path, location };
    switch (kind) {
      case "login": this.login = mark; break;
      case "home": this.home = mark; break;
      case "resetPassword": this.resetPassword = mark; break;
      case "verificationNotice": this.verificationNotice = mark; break;
      case "verifyEmail": this.verifyEmail = mark; break;
    }
  }

  /** A marked page that no route registers, or whose pattern lacks a parameter its links fill. */
  check(routes: readonly string[]): string[] {
    const problems: string[] = [];
    for (const kind of ["login", "home", "resetPassword", "verificationNotice", "verifyEmail"] as const) {
      const page = this.mark(kind);
      if (page === undefined) continue;
      const uris = routes.filter((route) => route === page.path);
      const { names, example } = PARAMETERS[kind];
      const missing = names.find((name) => !uris.every((uri) => uri.includes(`{${name}}`)));
      if (uris.length === 0) problems.push(`${describe(page, kind)}, but no route uses it`);
      else if (missing !== undefined) {
        problems.push(`${describe(page, kind)}, so its route needs the \`{${missing}}\` parameter, as in \`${example}\``);
      }
    }
    return problems;
  }

  /**
   * A verification page without `MustVerifyEmail`, or the derive without a page for its links
   * (`pages.rs` `check_verification`).
   */
  checkVerification(verifiesEmails: boolean): string[] {
    if (verifiesEmails) {
      if (this.verifyEmail !== undefined) return [];
      return [
        "the session guard's user type derives `MustVerifyEmail`, so verification links need a page to open: mark the handler of a route such as `/verify-email/{id}/{hash}` `#[laravel::auth::page(verify_email)]`",
      ];
    }
    const problems: string[] = [];
    for (const kind of ["verificationNotice", "verifyEmail"] as const) {
      const page = this.mark(kind);
      if (page === undefined) continue;
      problems.push(
        `${describe(page, kind)}, but the session guard's users don't verify their email: derive \`MustVerifyEmail\` for the user type`,
      );
    }
    return problems;
  }
}

function describe(page: Mark, kind: PageKind): string {
  return `\`${page.path}\` is marked \`${ATTRIBUTE[kind]}\` at ${page.location}`;
}

export function formatAuthProblems(problems: readonly string[]): string {
  return `the application's authentication pages are invalid:\n  - ${problems.join("\n  - ")}`;
}
