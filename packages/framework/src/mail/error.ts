/**
 * Mail failures. A `413` is a refused attachment (`attachment.rs` `too_large`). A permanent
 * provider rejection is not retried (`queue/delivery.rs` `refused`).
 */

export class MailError extends Error {
  readonly status: number;
  /** Sending again cannot succeed (`delivery.rs` `Refused` / a permanent 4xx). */
  readonly permanent: boolean;

  constructor(status: number, message: string, permanent = false) {
    super(message);
    this.name = "MailError";
    this.status = status;
    this.permanent = permanent;
  }
}

/** `mail.rs` `fail`: status 500, not permanent. */
export function fail(message: string): MailError {
  return new MailError(500, message, false);
}

export function isMailError(error: unknown): error is MailError {
  return error instanceof MailError;
}

/** `mail.rs` `check_line`. Tab is allowed; other controls are not. */
export function checkLine(value: string, what: string): void {
  if ([...value].some((char) => {
    const code = char.charCodeAt(0);
    return code !== 0x09 && ((code >= 0 && code <= 0x1f) || code === 0x7f);
  })) {
    throw fail(`${what} \`${escapeDebug(value)}\` can't contain line breaks or control characters`);
  }
}

/** `mail.rs` `check_token`: 1 to 256 ASCII letters, digits, `_`, or `-`. */
export function checkToken(value: string, what: string): void {
  const valid = value.length > 0
    && value.length <= 256
    && [...value].every((char) => /[A-Za-z0-9_-]/.test(char));
  if (!valid) {
    throw fail(`${what} \`${escapeDebug(value)}\` must be 1 to 256 ASCII letters, digits, \`_\`, or \`-\``);
  }
}

/** Rust `escape_debug` for the controls these messages quote. */
export function escapeDebug(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\u{${code.toString(16)}}`;
    else out += char;
  }
  return out;
}
