/**
 * Date parsing for the date rules (`dates.rs`). Calendar dates and RFC 3339 instants are read
 * the way the Rust rules read them: a fixed shape first, then a real-calendar check.
 */

export interface Calendar {
  kind: "calendar";
  /** Days since 1970-01-01. */
  days: number;
}
export interface Instant {
  kind: "instant";
  /** Nanoseconds since the Unix epoch. */
  nanos: bigint;
}
export type Temporal = Calendar | Instant;

function daysInMonth(year: number, month: number): number {
  return [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

/** Milliseconds since the epoch for a proleptic Gregorian date; `Date.UTC` maps years 0-99 to 1900-1999. */
function utc(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

function toDays(year: number, month: number, day: number): number {
  return Math.floor(utc(year, month, day) / 86_400_000);
}

/** `jiff::Timestamp::MAX`: 9999-12-30T22:00:00.999999999Z. */
const TIMESTAMP_MAX = (BigInt(Math.floor(utc(9999, 12, 30, 22) / 1000))) * 1_000_000_000n + 999_999_999n;

/** `dates.rs:calendar_str`: `YYYY-MM-DD`, year not `0000`, and a real date. */
export function calendarStr(text: string): Calendar | undefined {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(text);
  if (!match || match[1] === "0000") return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  return { kind: "calendar", days: toDays(year, month, day) };
}

/** `dates.rs:instant_str`: `YYYY-MM-DDTHH:MM:SS[.f{1,9}]` with `Z` or `±HH:MM`. */
export function instantStr(text: string): Instant | undefined {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?(?:[Zz]|([+-])([0-9]{2}):([0-9]{2}))$/
    .exec(text);
  if (!match) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  if (hour >= 24 || minute >= 60 || second >= 60) return undefined;
  let offsetSeconds = 0;
  if (match[8] !== undefined) {
    const oh = Number(match[9]);
    const om = Number(match[10]);
    if (oh >= 24 || om >= 60) return undefined;
    offsetSeconds = (match[8] === "-" ? -1 : 1) * (oh * 3600 + om * 60);
  }
  const fraction = BigInt((match[7] ?? "").padEnd(9, "0") || "0");
  const seconds = BigInt(Math.floor(utc(year, month, day, hour, minute, second) / 1000) - offsetSeconds);
  const nanos = seconds * 1_000_000_000n + fraction;
  return nanos > TIMESTAMP_MAX ? undefined : { kind: "instant", nanos };
}

export function compareTemporal(a: Temporal, b: Temporal): number | undefined {
  if (a.kind === "calendar" && b.kind === "calendar") return Math.sign(a.days - b.days);
  if (a.kind === "instant" && b.kind === "instant") return a.nanos < b.nanos ? -1 : a.nanos > b.nanos ? 1 : 0;
  return undefined;
}

export function todayDays(): number {
  return Math.floor(Date.now() / 86_400_000);
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

interface Parsed {
  year?: number;
  month?: number;
  day?: number;
  hour?: number;
  minute?: number;
  second?: number;
  yday?: number;
  weekday?: number;
  pm?: boolean;
  hour12?: number;
  offset?: boolean;
  zone?: boolean;
}

/**
 * `dates.rs:formatted`: whether `text` is exactly what `format` writes for a real date or a
 * time with an hour. Rust parses with jiff's strtime and checks the round trip, which makes
 * every field fixed-width, so this reads them fixed-width. Returns an error message, or
 * `undefined` when `text` matches.
 */
export function formatted(format: string, text: string): string | undefined {
  const parsed: Parsed = {};
  let position = 0;
  const digits = (width: number): number | undefined => {
    const chunk = text.slice(position, position + width);
    if (chunk.length !== width || !/^[0-9]+$/.test(chunk)) return undefined;
    position += width;
    return Number(chunk);
  };
  const literal = (value: string): boolean => {
    if (!text.startsWith(value, position)) return false;
    position += value.length;
    return true;
  };
  const name = (names: string[], short: boolean): number | undefined => {
    for (const [index, full] of names.entries()) {
      const candidate = short ? full.slice(0, 3) : full;
      if (text.slice(position, position + candidate.length) === candidate) {
        position += candidate.length;
        return index;
      }
    }
    return undefined;
  };
  const run = (spec: string): string | undefined => {
    for (let i = 0; i < spec.length; i += 1) {
      const char = spec[i]!;
      if (char !== "%") {
        if (!literal(char)) return "input does not match the format";
        continue;
      }
      i += 1;
      const directive = spec[i];
      if (directive === undefined) return "format ends with a lone `%`";
      let value: number | undefined;
      switch (directive) {
        case "%": if (!literal("%")) return "mismatch"; break;
        case "Y": value = digits(4); if (value === undefined) return "bad year"; parsed.year = value; break;
        case "y": value = digits(2); if (value === undefined) return "bad year"; parsed.year = value < 69 ? 2000 + value : 1900 + value; break;
        case "m": value = digits(2); if (value === undefined) return "bad month"; parsed.month = value; break;
        case "d": value = digits(2); if (value === undefined) return "bad day"; parsed.day = value; break;
        case "e": if (text[position] === " ") position += 1; value = digits(text[position] === " " ? 1 : 2); if (value === undefined) return "bad day"; parsed.day = value; break;
        case "j": value = digits(3); if (value === undefined) return "bad day of year"; parsed.yday = value; break;
        case "H": value = digits(2); if (value === undefined) return "bad hour"; parsed.hour = value; break;
        case "I": value = digits(2); if (value === undefined) return "bad hour"; parsed.hour12 = value; break;
        case "M": value = digits(2); if (value === undefined) return "bad minute"; parsed.minute = value; break;
        case "S": value = digits(2); if (value === undefined) return "bad second"; parsed.second = value; break;
        case "p": {
          const meridiem = text.slice(position, position + 2);
          if (meridiem !== "AM" && meridiem !== "PM") return "bad meridiem";
          parsed.pm = meridiem === "PM";
          position += 2;
          break;
        }
        case "b": case "h": value = name(MONTHS, true); if (value === undefined) return "bad month name"; parsed.month = value + 1; break;
        case "B": value = name(MONTHS, false); if (value === undefined) return "bad month name"; parsed.month = value + 1; break;
        case "a": value = name(WEEKDAYS, true); if (value === undefined) return "bad weekday"; parsed.weekday = value; break;
        case "A": value = name(WEEKDAYS, false); if (value === undefined) return "bad weekday"; parsed.weekday = value; break;
        case "F": { const error = run("%Y-%m-%d"); if (error) return error; break; }
        case "T": { const error = run("%H:%M:%S"); if (error) return error; break; }
        case "R": { const error = run("%H:%M"); if (error) return error; break; }
        case "z": {
          const match = /^[+-][0-9]{2}(:?[0-9]{2})?/.exec(text.slice(position));
          if (!match) return "bad offset";
          position += match[0].length;
          parsed.offset = true;
          break;
        }
        case "Z": {
          const match = /^[A-Za-z_/+-]+/.exec(text.slice(position));
          if (!match) return "bad zone";
          position += match[0].length;
          parsed.zone = true;
          break;
        }
        default: return `unknown directive %${directive}`;
      }
    }
    return undefined;
  };
  const error = run(format);
  if (error) return error;
  if (position !== text.length) return "trailing input";

  const hasDate = parsed.year !== undefined || parsed.month !== undefined || parsed.day !== undefined
    || parsed.yday !== undefined || parsed.weekday !== undefined;
  let hour = parsed.hour;
  if (parsed.hour12 !== undefined) {
    if (parsed.hour12 < 1 || parsed.hour12 > 12 || parsed.pm === undefined) return "bad 12-hour time";
    hour = (parsed.hour12 % 12) + (parsed.pm ? 12 : 0);
  }
  if (!hasDate && hour === undefined) return "expected a complete date or a time with an hour";
  if (hour !== undefined && hour >= 24) return "bad hour";
  if ((parsed.minute ?? 0) >= 60 || (parsed.second ?? 0) >= 60) return "bad time";
  if (hasDate) {
    const { year, month, day } = parsed;
    if (year === undefined) return "missing year";
    if (year === 0) return "bad year";
    if (parsed.yday !== undefined && month === undefined && day === undefined) {
      const max = daysInMonth(year, 2) === 29 ? 366 : 365;
      if (parsed.yday < 1 || parsed.yday > max) return "bad day of year";
    } else {
      if (month === undefined || day === undefined) return "missing month or day";
      if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return "bad date";
      if (parsed.weekday !== undefined && new Date(utc(year, month, day)).getUTCDay() !== parsed.weekday) {
        return "weekday does not match the date";
      }
    }
  }
  return undefined;
}

/** `jiff::tz::TimeZone::get`: an IANA name, not an offset. */
export function validTimezone(name: string): boolean {
  if (name === "" || /[\s]|^[+-]/.test(name)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}
