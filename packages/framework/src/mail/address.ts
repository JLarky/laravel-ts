/**
 * `laravel-rust-core-0.1.4/src/mail/address.rs` and `mail/recipients.rs`.
 * Addresses are checked when an email renders, not when they are created.
 */

import { validEmail } from "../validation/text.ts";
import { checkLine, escapeDebug, fail } from "./error.ts";

const PLAIN = /[\p{L}\p{N} !#$%&'*+\-/=?^_`{|}~]/u;

/** An email address and an optional display name (`address.rs`). */
export class Address {
  readonly email: string;
  readonly name?: string;

  constructor(email: string, name?: string) {
    this.email = email;
    this.name = name;
  }

  static new(email: string): Address {
    return new Address(email);
  }

  withName(name: string): Address {
    return new Address(this.email, name);
  }

  /**
   * International domains in ASCII, as `user@xn--bcher-kva.de` (`address.rs` `into_ascii`).
   * A domain that is already ASCII is unchanged.
   */
  intoAscii(): Address {
    const at = this.email.lastIndexOf("@");
    if (at === -1) return this;
    const local = this.email.slice(0, at);
    const domain = this.email.slice(at + 1);
    let ascii = domain;
    try {
      ascii = new URL(`http://${domain}`).hostname;
    } catch {
      ascii = domain;
    }
    if (ascii === "" || ascii === domain) return this;
    return new Address(`${local}@${ascii}`, this.name);
  }

  /** `Display`: quote a name that contains punctuation (`address.rs` tests). */
  toString(): string {
    if (this.name === undefined || this.name === "") return this.email;
    const plain = [...this.name].every((char) => PLAIN.test(char));
    if (plain) return `${this.name} <${this.email}>`;
    const escaped = this.name.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    return `"${escaped}" <${this.email}>`;
  }
}

export type AddressLike =
  | string
  | Address
  | readonly [string, string]
  | { email: string; name?: string };

/** One recipient or a list of them (`address.rs` `Recipients`). */
export type Recipients = AddressLike | readonly AddressLike[];

export function intoAddresses(recipients: Recipients): Address[] {
  // A two-string array whose second value isn't an email is `(email, name)`, as Rust's tuple is.
  // `["ops@acme.test", "support@acme.test"]` stays two recipients.
  if (Array.isArray(recipients) && recipients.length === 2 && typeof recipients[0] === "string" && typeof recipients[1] === "string" && !validEmail(recipients[1])) {
    return [new Address(recipients[0], recipients[1])];
  }
  const list = Array.isArray(recipients) ? recipients : [recipients as AddressLike];
  return list.map((value) => intoAddress(value as AddressLike));
}

export function intoAddress(value: AddressLike): Address {
  if (value instanceof Address) return value;
  if (typeof value === "string") return new Address(value);
  if (Array.isArray(value)) {
    const pair = value as readonly [string, string];
    return new Address(pair[0], pair[1]);
  }
  const record = value as { email: string; name?: string };
  return new Address(record.email, record.name);
}

/** `recipients.rs` `check`. */
export function checkAddress(address: Address, role: string): void {
  if (!validEmail(address.email)) {
    throw fail(`the ${role} address \`${escapeDebug(address.email)}\` isn't a valid email address`);
  }
  if (address.name !== undefined) checkLine(address.name, `the ${role} display name`);
}
