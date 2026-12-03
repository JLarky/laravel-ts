import { type InputValue } from "./input.ts";

/**
 * `numeric.rs` `Decimal`: an exact decimal read from text, compared and tested for multiples
 * without going through a float. `magnitude` is the position of the decimal point relative to
 * the first significant digit, so `12.5` is `{digits: "125", magnitude: 2n}`.
 */
export class Decimal {
  readonly negative: boolean;
  readonly digits: string;
  readonly magnitude: bigint;

  private constructor(negative: boolean, digits: string, magnitude: bigint) {
    this.negative = negative;
    this.digits = digits;
    this.magnitude = magnitude;
  }

  /** `Decimal::from_value`. */
  static fromValue(value: InputValue | undefined): Decimal | undefined {
    if (typeof value === "string") return Decimal.parse(value);
    if (typeof value === "number") return Decimal.parse(numberText(value));
    return undefined;
  }

  /** `Decimal::parse`. */
  static parse(input: string): Decimal | undefined {
    let text = input.trim();
    if (text === "") return undefined;
    const negative = text.startsWith("-");
    if (text.startsWith("+") || text.startsWith("-")) text = text.slice(1);
    let mantissa = text;
    let exponent = 0n;
    const e = text.search(/[eE]/);
    if (e !== -1) {
      mantissa = text.slice(0, e);
      const exponentText = text.slice(e + 1);
      const unsigned = exponentText.replace(/^[+-]/, "");
      if (unsigned === "" || !/^[0-9]+$/.test(unsigned)) return undefined;
      exponent = BigInt(exponentText);
      if (exponent > 9223372036854775807n || exponent < -9223372036854775808n) return undefined;
    }
    let integer = mantissa;
    let fraction = "";
    const dot = mantissa.indexOf(".");
    if (dot !== -1) {
      integer = mantissa.slice(0, dot);
      fraction = mantissa.slice(dot + 1);
      if (fraction.includes(".")) return undefined;
    }
    if ((integer === "" && fraction === "") || !/^[0-9]*$/.test(integer) || !/^[0-9]*$/.test(fraction)) {
      return undefined;
    }
    const digits = (integer + fraction).replace(/^0+/, "");
    const magnitude = digits === "" ? 0n : exponent - BigInt(fraction.length) + BigInt(digits.length);
    return new Decimal(negative && digits !== "", digits.replace(/0+$/, ""), magnitude);
  }

  /** `Decimal::compare`: negative, zero or positive, as `Ordering` does. */
  compare(other: Decimal): number {
    if (this.negative !== other.negative) return this.negative ? -1 : 1;
    let absolute: number;
    if (this.digits === "" && other.digits === "") absolute = 0;
    else if (this.digits === "") absolute = -1;
    else if (other.digits === "") absolute = 1;
    else if (this.magnitude !== other.magnitude) absolute = this.magnitude < other.magnitude ? -1 : 1;
    else absolute = this.digits < other.digits ? -1 : this.digits > other.digits ? 1 : 0;
    return this.negative ? -absolute : absolute;
  }

  equals(other: Decimal): boolean {
    return this.negative === other.negative && this.digits === other.digits
      && (this.digits === "" || this.magnitude === other.magnitude);
  }

  /** `Decimal::multiple_of`. */
  multipleOf(divisor: Decimal): boolean {
    if (divisor.digits === "") return false;
    if (this.digits === "") return true;
    const exponent = (this.magnitude - BigInt(this.digits.length))
      - (divisor.magnitude - BigInt(divisor.digits.length));
    if (exponent < 0n) return false;
    const denominator = BigInt(divisor.digits);
    const remainder = BigInt(this.digits) % denominator;
    if (remainder === 0n) return true;
    return (remainder * modPow(10n, exponent, denominator)) % denominator === 0n;
  }
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n % modulus;
  let b = base % modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

export function numberText(value: number): string {
  return String(value);
}

/**
 * `numeric.rs` `Number`: a rule's numeric bound, kept as the text it was written with so a
 * message shows `10`, not `10.0`.
 */
export class Num {
  readonly text: string;
  readonly decimal: Decimal | undefined;

  constructor(text: string) {
    this.text = text;
    this.decimal = Decimal.parse(text);
  }

  static from(value: number | bigint | Num): Num {
    if (value instanceof Num) return value;
    return new Num(String(value));
  }

  toString(): string {
    return this.text;
  }
}
