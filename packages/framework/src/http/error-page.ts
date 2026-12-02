import { STATUS_CODES } from "node:http";

/**
 * `laravel-rust-core`'s `html::escape`, used by the error renderer: `& < > " '` become entities.
 */
export function htmlEscape(text: string): string {
  return text.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#039;";
    }
  });
}

/** The status line's reason phrase, as `laravel::error::reason` gives it. */
export function reasonPhrase(status: number): string {
  const reasons: Record<number, string> = {
    413: "Content Too Large",
    419: "Page Expired",
    422: "Unprocessable Content",
    500: "Server Error",
  };
  return reasons[status] ?? STATUS_CODES[status] ?? "Error";
}

/** `laravel-rust-http`'s `errors/page.css`, byte for byte: the production error page's stylesheet.
 * A cooked (not `String.raw`) template: Bun's transpiler re-encodes the U+2212 minus as a `\u`
 * escape, which cooking turns back into the same character. The CSS has no backslashes or `${`. */
const ERROR_PAGE_STYLE = `.laravel-error, .laravel-error * { box-sizing: border-box; }
.laravel-error {
    position: fixed;
    inset: 0;
    overflow: auto;
    z-index: 2147483647;
    font: 15px/1.6 ui-sans-serif, system-ui, -apple-system, sans-serif;
    background: #fafaf9;
    color: #1c1917;
    text-align: left;
}
.laravel-error .center {
    min-height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 1rem;
    color: #78716c;
    font-size: 1.1rem;
}
.laravel-error .center strong { color: #1c1917; padding-right: 1rem; border-right: 1px solid #d6d3d1; }

.laravel-error.debug { background: #fafafa; color: #171717; line-height: 1.5; }
.laravel-error.debug .header-section { padding-top: 0; padding-bottom: 0; }
.laravel-error.debug header { padding-bottom: 0; }
.laravel-error.debug .diagnostics-section { padding-top: 3.5rem; }
.laravel-error.debug h1, .laravel-error.debug header p, .laravel-error.debug .location { overflow-wrap: anywhere; }
.laravel-error.debug .badges { flex-wrap: wrap; }
.laravel-error.debug .badge {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    height: 1.5rem;
    padding: 0 .375rem;
    border-radius: .375rem;
    font: .75rem/1 ui-monospace, monospace;
}
.laravel-error.debug .request-url { position: relative; top: 1.25rem; min-height: 2.5rem; padding-top: .375rem; padding-bottom: .375rem; }
.laravel-error.debug .request-url > :last-child { min-width: 0; overflow-wrap: anywhere; }
.laravel-error.debug .source-panel summary { min-height: 2.75rem; padding: .75rem 1rem; cursor: pointer; overflow-wrap: anywhere; }
.laravel-error.debug .source-panel summary::after { content: '−'; margin-left: auto; }
.laravel-error.debug .source-panel:not([open]) summary::after { content: '+'; }
.laravel-error.debug .source-dot { width: .5rem; height: .5rem; border-radius: 50%; flex-shrink: 0; }
.laravel-error.debug .source-code { overflow-x: auto; }
.laravel-error.debug .source-code pre { min-width: max-content; margin: 0; }
.laravel-error.debug .source-line { display: block; height: 1.75rem; padding: .25rem 1rem; line-height: 1.25rem; }
.laravel-error.debug .source-line:nth-child(even) { background: #fff; }
.laravel-error.debug .source-line[aria-current] { background: #fecdd3; }
.laravel-error.debug .line-number { display: inline-block; width: 3rem; margin-right: 1.5rem; color: #737373; user-select: none; }
.laravel-error.debug .source-unavailable { padding: 1rem; }
.laravel-error.debug .context-row { min-height: 2.5rem; padding: .5rem 0; }
.laravel-error.debug .context-row dt { flex-shrink: 0; }
.laravel-error.debug .context-row dd { min-width: 0; max-width: 70%; overflow-wrap: anywhere; }
.laravel-error.debug .context-rule { min-width: 1.5rem; height: .75rem; }
.laravel-error.debug .causes { padding-left: 1.5rem; list-style: decimal; overflow-wrap: anywhere; }
@media (max-width: 600px) {
    .laravel-error.debug .line-number { width: 2rem; margin-right: .75rem; }
    .laravel-error.debug .context-row { flex-wrap: wrap; }
    .laravel-error.debug .context-row dd { width: 100%; max-width: 100%; }
}
@media (prefers-color-scheme: dark) {
    .laravel-error { background: #0c0a09; color: #e7e5e4; }
    .laravel-error .center strong { color: #fafaf9; }
    .laravel-error.debug { background: #171717; color: #fff; }
    .laravel-error.debug .source-line:nth-child(even) { background: #ffffff05; }
    .laravel-error.debug .source-line[aria-current] { background: #881337; }
    .laravel-error.debug .source-line[aria-current] .line-number { color: #fff; }
    .laravel-error.debug .syntax-token { color: var(--shiki-dark) !important; }
}
`;

/**
 * Laravel Rust's production error page (`errors::page::simple`): the exact bytes the Rust app
 * answers an HTML-negotiated error with, title and message escaped as `html::escape` does.
 */
export function errorPage(status: number, message: string): string {
  const reason = htmlEscape(reasonPhrase(status));
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${status} ${reason}</title><style>body{margin:0}${ERROR_PAGE_STYLE}</style></head><body><div class="laravel-error"><div class="center"><strong>${status}</strong><span>${htmlEscape(message)}</span></div></div></body></html>`;
}
