/**
 * `laravel-rust-notifications-0.1.4/src/sms/message.rs`.
 */

import { uuid7 } from "../queue/uuid.ts";

export class PhoneNumber {
  readonly #raw: string;

  constructor(number: string) {
    this.#raw = number;
  }

  asStr(): string {
    return this.#raw;
  }

  normalized(): PhoneNumber {
    const number = this.#raw.replace(/[ \-().]/g, "");
    const digits = number.startsWith("+") ? number.slice(1) : "";
    const valid =
      digits.length >= 7 &&
      digits.length <= 15 &&
      /^[0-9]+$/.test(digits) &&
      !digits.startsWith("0");
    if (!valid || !number.startsWith("+")) {
      throw new Error(
        `phone number \`${JSON.stringify(this.#raw)}\` must be in E.164 form, such as \`+15555550123\``,
      );
    }
    return new PhoneNumber(number);
  }

  toString(): string {
    return this.#raw;
  }
}

export function phoneNumber(number: string | PhoneNumber): PhoneNumber {
  return number instanceof PhoneNumber ? number : new PhoneNumber(number);
}

export class Message {
  readonly #text: string;
  #from?: string;

  constructor(text: string) {
    this.#text = text;
  }

  static fromText(text: string): Message {
    return new Message(text);
  }

  from(from: string): this {
    this.#from = from;
    return this;
  }

  render(to: PhoneNumber, defaultFrom?: string): Sms {
    const recipient = to.normalized();
    if (this.#text.length === 0) throw new Error("the SMS has no text");
    const from = this.#from ?? defaultFrom;
    if (from !== undefined && (from.length === 0 || [...from].some((c) => c.charCodeAt(0) < 32))) {
      throw new Error(`SMS sender \`${JSON.stringify(from)}\` must be a number or a sender ID`);
    }
    return new Sms(uuid7(), from, recipient, this.#text);
  }
}

export class Sms {
  readonly #id: string;
  readonly #from?: string;
  readonly #to: PhoneNumber;
  readonly #text: string;

  constructor(id: string, from: string | undefined, to: PhoneNumber, text: string) {
    this.#id = id;
    this.#from = from;
    this.#to = to;
    this.#text = text;
  }

  id(): string {
    return this.#id;
  }

  from(): string | undefined {
    return this.#from;
  }

  to(): PhoneNumber {
    return this.#to;
  }

  text(): string {
    return this.#text;
  }

  encrypt(encrypter: { encryptString(value: string): string }): string {
    return encrypter.encryptString(
      JSON.stringify({
        id: this.#id,
        from: this.#from,
        to: this.#to.asStr(),
        text: this.#text,
      }),
    );
  }

  static decrypt(payload: string, encrypter: { decryptString(payload: string): string }): Sms {
    const sealed = JSON.parse(encrypter.decryptString(payload)) as {
      id: string;
      from?: string;
      to: string;
      text: string;
    };
    return new Sms(sealed.id, sealed.from, new PhoneNumber(sealed.to), sealed.text);
  }
}

export class SentSms {
  readonly id?: string;
  constructor(id?: string) {
    this.id = id;
  }
}