// Ports Laravel Rust's logging: the channel and level configuration read from
// the environment (`laravel-rust-core-0.1.4/src/config/logging.rs`) and the
// channel layer that `init_logging` builds for each channel
// (`laravel-rust-0.1.4/src/foundation/logging.rs`): the level filter with work
// spans such as the request span retained at every channel level, the field
// formatting at span creation, and the text and JSON line formats.
//
// Skipped, with the reason recorded in `HTTP_PARITY.md`: ANSI colours (the
// benchmark pipes stderr, so lines are plain), the local-only short request
// line, the console error-report deduplication, Laravel Cloud's socket writer,
// and non-blocking background writers (nothing is written on the benchmark's
// request path, so a synchronous write only ever runs on a real warning).

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { parseEnv } from "node:util";
import { onWorkers } from "../runtime/host.ts";
import { Context } from "./context.ts";
import {
  CACHE_TARGET,
  DB_TARGET,
  DisplayValue,
  MAIL_TARGET,
  REDIS_TARGET,
  requestScope,
  SMS_TARGET,
  setSubscriber,
  UNTRACED_TARGET,
  type FieldValue,
  type Level,
  type LogEvent,
  type Span,
  type Subscriber,
  COMMAND_TARGET,
  QUEUE_TARGET,
  REQUEST_TARGET,
  SCHEDULE_TARGET,
  TICK_TARGET,
  WORKFLOW_TARGET,
} from "./telemetry.ts";

/** `config/logging.rs::Destination`: where a channel writes. */
export type Destination = "stderr" | "stdout" | "daily" | "laravel-cloud-socket";

/** `config/logging.rs::LogFormat`: how each line is written. */
export type LogFormat = "text" | "json";

/** A destination for log lines, with its own level and format when they differ from the defaults. */
export interface LogChannelConfig {
  destination: Destination;
  /** The channel's level, or `undefined` to use the default level. */
  level?: string;
  /** The channel's format, or `undefined` to use the default format. */
  format?: LogFormat;
}

/** `config/logging.rs::Logging`: the default level and format, and the channels that receive each line. */
export interface LoggingConfig {
  /** A level such as `debug`, or a filter such as `info,my_app=debug`. */
  level: string;
  format: LogFormat;
  channels: LogChannelConfig[];
  /** The directory where the `daily` channel writes its files. */
  path: string;
  /** How many days of files the `daily` channel keeps, or `0` to keep every file. */
  days: number;
}

/** Where a channel's lines go; `init_logging` provides the process's writers. */
export type LineWriter = (line: string) => void;

const LEVEL_NAMES = ["trace", "debug", "info", "warn", "error", "off"];

const LEVEL_NUMBERS: Record<string, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4, off: -1 };

/** `config/logging.rs::level_name`: syslog names map to their closest `tracing` level. */
function levelName(level: string): string {
  const lower = level.toLowerCase();
  if (lower === "notice") return "info";
  if (lower === "warning") return "warn";
  if (lower === "critical" || lower === "alert" || lower === "emergency") return "error";
  return level;
}

/**
 * `LogLevel::from_str`: a level, or a filter of levels per target. Each directive
 * without a `=` must be a level, because `tracing` would read a typo such as
 * `verbose` as the name of a module and log nothing else.
 */
export function parseLogLevel(filter: string): string {
  const directives = filter
    .split(",")
    .map((directive) => directive.trim())
    .filter((directive) => directive !== "")
    .map((directive) => {
      const separator = directive.lastIndexOf("=");
      if (separator !== -1) {
        const target = directive.slice(0, separator);
        const level = levelName(directive.slice(separator + 1));
        if (!LEVEL_NAMES.some((known) => known === level.toLowerCase())) {
          throw new Error(
            `\`${directive.slice(separator + 1)}\` isn't one of: ${LEVEL_NAMES.join(", ")}, `
              + "or a filter such as `info,my_app=debug`",
          );
        }
        return `${target}=${level}`;
      }
      const level = levelName(directive);
      if (!LEVEL_NAMES.some((known) => known === level.toLowerCase())) {
        throw new Error(
          `\`${directive}\` isn't one of: ${LEVEL_NAMES.join(", ")}, or a filter such as \`info,my_app=debug\``,
        );
      }
      return level;
    });
  return directives.join(",");
}

/** One parsed `EnvFilter` directive: a target's level, or the global level when `target` is `undefined`. */
interface LevelDirective {
  target: string | undefined;
  level: string;
}

function directivesOf(filter: string): LevelDirective[] {
  return filter
    .split(",")
    .filter((directive) => directive !== "")
    .map((directive) => {
      const separator = directive.lastIndexOf("=");
      if (separator === -1) return { target: undefined, level: directive };
      return { target: directive.slice(0, separator), level: directive.slice(separator + 1) };
    });
}

/**
 * `tracing_subscriber::EnvFilter`'s per-callsite decision, reduced to: a target
 * matches a directive whose target is its prefix, a directive without a target
 * matches everything, and any matching directive whose level is at or below the
 * event's enables it. The benchmark's `LOG_LEVEL` is a bare level, where this
 * matches `EnvFilter` exactly.
 */
function filterEnables(directives: LevelDirective[], target: string, level: Level): boolean {
  return directives.some((directive) => {
    if (directive.target !== undefined && !target.startsWith(directive.target)) return false;
    const ceiling = LEVEL_NUMBERS[directive.level.toLowerCase()]!;
    if (ceiling === -1) return false;
    return LEVEL_NUMBERS[level]! >= ceiling;
  });
}

/** `logging.rs::is_operation_span`'s targets: query, cache, Redis, mail, and SMS spans stay out of every channel. */
const OPERATION_SPAN_TARGETS = new Set([DB_TARGET, CACHE_TARGET, REDIS_TARGET, MAIL_TARGET, SMS_TARGET, UNTRACED_TARGET]);

/** `logging.rs::WorkSpan`: how a framework work span maps onto a top-level JSON object. */
interface WorkSpan {
  target: string;
  span: string;
  object: string;
  nameField: string | undefined;
  omit: string[];
  prefix: string;
}

/** `logging.rs::WORK_SPANS`, shared between the span-retention filter and the JSON line format. */
const WORK_SPANS: WorkSpan[] = [
  { target: REQUEST_TARGET, span: "request", object: "request", nameField: undefined, omit: [], prefix: "" },
  { target: COMMAND_TARGET, span: "command", object: "command", nameField: "command", omit: [], prefix: "" },
  { target: QUEUE_TARGET, span: "job", object: "job", nameField: "job", omit: [], prefix: "" },
  { target: SCHEDULE_TARGET, span: "scheduled_task", object: "scheduled_task", nameField: "task", omit: [], prefix: "" },
  { target: TICK_TARGET, span: "tick", object: "tick", nameField: "tick", omit: [], prefix: "" },
  { target: WORKFLOW_TARGET, span: "workflow", object: "workflow", nameField: "name", omit: [], prefix: "workflow." },
  { target: WORKFLOW_TARGET, span: "step", object: "workflow", nameField: undefined, omit: ["run", "name"], prefix: "workflow." },
];

function workSpan(target: string, name: string): WorkSpan | undefined {
  return WORK_SPANS.find((work) => work.target === target && work.span === name);
}

/** `logging.rs::is_telemetry_field`: the OpenTelemetry attribute fields, which no channel formats. */
const TELEMETRY_FIELDS = new Set([
  "otel.name",
  "otel.kind",
  "otel.status_code",
  "http.request.method",
  "http.request.method_original",
  "http.route",
  "http.response.status_code",
  "http.request.resend_count",
  "url.path",
  "url.scheme",
  "url.full",
  "server.address",
  "server.port",
  "process.exit.code",
  "messaging.system",
  "messaging.operation.name",
  "messaging.operation.type",
  "messaging.destination.name",
  "messaging.message.id",
]);

interface Metadata {
  kind: "span" | "event";
  target: string;
  name: string;
  level: Level;
}

/**
 * `logging.rs::channel_layer`'s filter: work spans such as the request span are
 * retained at every channel level, so a warning-only channel still records the
 * span's fields, while events below the level are dropped and operation spans
 * (queries, cache, Redis, mail, SMS) are never recorded.
 */
function channelEnabled(channel: Channel, metadata: Metadata): boolean {
  const byLevel = filterEnables(channel.directives, metadata.target, metadata.level);
  const retainedWorkSpan = metadata.kind === "span"
    && workSpan(metadata.target, metadata.name) !== undefined
    && LEVEL_NUMBERS[metadata.level]! <= LEVEL_NUMBERS.info!;
  if (!(byLevel || retainedWorkSpan)) return false;
  return !(metadata.kind === "span" && OPERATION_SPAN_TARGETS.has(metadata.target));
}

/** A value as Rust's `{:?}` formats a string: quoted, with the control characters escaped. */
function debugString(value: string): string {
  let out = '"';
  for (const char of value) {
    switch (char) {
      case '"': out += '\\"'; break;
      case "\\": out += "\\\\"; break;
      case "\n": out += "\\n"; break;
      case "\r": out += "\\r"; break;
      case "\t": out += "\\t"; break;
      default:
        if (char < " " || char === "\x7f") out += `\\u{${char.codePointAt(0)!.toString(16)}}`;
        else out += char;
    }
  }
  return `${out}"`;
}

/** One field as `fmt`'s `DefaultVisitor` writes it: the message bare, values as `name=value`. */
function textField(name: string, value: Exclude<FieldValue, undefined>): string {
  if (name === "message") return typeof value === "string" ? value : String(value);
  const formatted = value instanceof DisplayValue ? value.text
    : typeof value === "string" ? debugString(value)
    : String(value);
  return `${name}=${formatted}`;
}

/** `fmt`'s `DefaultVisitor`: `name=value` fields, space separated, the first without a leading space. */
function textFields(entries: Array<[string, FieldValue]>, alreadyWritten: boolean): string {
  let out = "";
  let first = !alreadyWritten;
  for (const [name, value] of entries) {
    if (value === undefined) continue;
    if (!first) out += " ";
    first = false;
    out += textField(name, value);
  }
  return out;
}

/** The span's recorded, non-telemetry fields, as a text channel formats them at span creation. */
function textSpanFields(span: Span): string {
  return textFields([...span.fields].filter(([name]) => !TELEMETRY_FIELDS.has(name)), false);
}

/** The span's recorded, non-telemetry fields, as a JSON channel collects them at span creation. */
function jsonSpanFields(span: Span): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [name, value] of span.fields) {
    if (value === undefined || TELEMETRY_FIELDS.has(name)) continue;
    fields[name] = value instanceof DisplayValue ? value.text : value;
  }
  return fields;
}

/** `tracing_subscriber::fmt::time::SystemTime`: the UTC time to microsecond precision. */
function timestamp(): string {
  const now = new Date();
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`
    + `T${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`
    + `.${pad(now.getUTCMilliseconds() * 1000, 6)}Z`;
}

/** `fmt`'s `FmtLevel`: the level, right-aligned to five characters. */
const LEVEL_TEXT: Record<Level, string> = {
  trace: "TRACE",
  debug: "DEBUG",
  info: " INFO",
  warn: " WARN",
  error: "ERROR",
};

/** `logging.rs::WithContext`'s context values: a key kept bare when it reads as a field name. */
function contextKey(key: string): string {
  const bare = [...key].every((char) => /[\p{L}\p{N}]/u.test(char) || char === "_" || char === "-" || char === ".");
  return bare ? key : JSON.stringify(key);
}

/**
 * The text channel's event line, `fmt`'s full format with the context's values
 * appended (`logging.rs::WithContext` over `tracing_subscriber::fmt::format()`):
 *
 * ```text
 * 2026-11-26T01:34:45.210307Z  WARN request{id=abc method=GET}: laravel::request: the card was declined tenant=acme
 * ```
 */
function textLine(event: LogEvent, channel: Channel): string {
  const scope = requestScope.getStore();
  let line = `${timestamp()} ${LEVEL_TEXT[event.level]} `;
  if (scope) {
    const fields = scope.span.formatted.get(channel)?.text;
    line += `${scope.span.name}${fields ? `{${fields}}` : ""}: `;
  }
  line += `${event.target}: `;
  line += textFields([...event.fields, ["message", event.message]], false);
  // `WithContext` reads the values of `Context::current()` (`logging.rs`).
  const values = Context.current()?.values().logged;
  if (values) {
    for (const [key, value] of values) line += ` ${contextKey(key)}=${JSON.stringify(value)}`;
  }
  return `${line}\n`;
}

/** `logging.rs::JsonLine`'s level names: `warn` is `warning`. */
const JSON_LEVELS: Record<Level, string> = { trace: "trace", debug: "debug", info: "info", warn: "warning", error: "error" };

/**
 * `logging.rs::JsonLine`: the event as one JSON object, with each work span of
 * the event as an object of its own and the event's own fields as `fields`:
 *
 * ```json
 * {"time":"2026-11-26T01:34:45.210307Z","level":"warning","message":"…","target":"laravel::request",
 *  "request":{"id":"…","method":"GET","path":"/api/v1/chirps","route":"/api/v1/chirps"},
 *  "fields":{"status":200},"context":{"tenant":"acme"}}
 * ```
 */
function jsonLine(event: LogEvent, channel: Channel): string {
  const scope = requestScope.getStore();
  const fields: Record<string, unknown> = {};
  for (const [name, value] of event.fields) {
    // A record from the `log` crate carries its metadata as fields, which the line already has.
    if (name.startsWith("log.") || value === undefined) continue;
    fields[name] = value instanceof DisplayValue ? value.text : value;
  }

  const line: Record<string, unknown> = {};
  line.time = timestamp();
  line.level = JSON_LEVELS[event.level];
  line.message = event.message;
  line.target = event.target;
  const error: Record<string, unknown> = {};
  if (event.target === "laravel::errors") {
    for (const key of ["type", "location", "causes"]) {
      if (key in fields) {
        error[key] = fields[key];
        delete fields[key];
      }
    }
  }
  if (Object.keys(error).length > 0) line.error = error;

  const spans: Record<string, unknown> = {};
  if (scope) {
    const spanFields = { ...scope.span.formatted.get(channel)?.json };
    const spec = workSpan(scope.span.target, scope.span.name);
    if (!spec) {
      spans[scope.span.name] = spanFields;
    } else {
      if (spec.prefix !== "") {
        for (const key of Object.keys(spanFields)) {
          if (key.startsWith(spec.prefix)) {
            spanFields[key.slice(spec.prefix.length)] = spanFields[key];
            delete spanFields[key];
          }
        }
      }
      for (const key of spec.omit) delete spanFields[key];
      const work: Record<string, unknown> = {};
      if (spec.nameField !== undefined && spec.nameField in spanFields) {
        work.name = spanFields[spec.nameField];
        delete spanFields[spec.nameField];
      }
      const cloudRequestId = Context.current()?.request()?.cloudRequestId;
      if (spec.object === "request" && cloudRequestId !== undefined) {
        if ("id" in spanFields) {
          work.id = spanFields.id;
          delete spanFields.id;
        }
        work.cloud_request_id = cloudRequestId;
      }
      Object.assign(work, spanFields);
      const parent = line[spec.object];
      if (spec.object !== spec.span && parent !== undefined && typeof parent === "object") {
        Object.assign(parent as Record<string, unknown>, work);
      } else {
        line[spec.object] = work;
      }
    }
  }
  if (Object.keys(spans).length > 0) line.spans = spans;
  if (Object.keys(fields).length > 0) line.fields = fields;
  const values = Context.current()?.values().logged;
  if (values && values.size > 0) line.context = Object.fromEntries(values);
  return `${JSON.stringify(line)}\n`;
}

/** One configured channel: its destination, its filter, its format, and where it writes. */
interface Channel {
  destination: Destination;
  directives: LevelDirective[];
  format: LogFormat;
  writer: LineWriter | undefined;
}

/** The channels of one `init_logging`, as `tracing`'s layers see spans and events. */
class ChannelSubscriber implements Subscriber {
  readonly #channels: Channel[];

  constructor(channels: Channel[]) {
    this.#channels = channels;
  }

  /** The fmt layer formats a retained span's fields when the span is created. */
  onSpanCreated(span: Span): void {
    for (const channel of this.#channels) {
      if (!channelEnabled(channel, { kind: "span", target: span.target, name: span.name, level: span.level })) continue;
      const cache: { text?: string; json?: Record<string, unknown> } = {};
      if (channel.format === "json") cache.json = jsonSpanFields(span);
      else cache.text = textSpanFields(span);
      span.formatted.set(channel, cache);
    }
  }

  /** The fmt layer appends a field recorded later to the span's formatted fields. */
  onSpanRecord(span: Span, name: string, value: FieldValue): void {
    // `WithoutTelemetry` leaves the OpenTelemetry attribute fields out of every channel.
    if (value === undefined || TELEMETRY_FIELDS.has(name)) return;
    for (const [key, cache] of span.formatted) {
      const channel = key as Channel;
      if (channel.format === "json") {
        if (cache.json !== undefined) cache.json[name] = value instanceof DisplayValue ? value.text : value;
      } else if (cache.text !== undefined) {
        cache.text += `${cache.text === "" ? "" : " "}${textField(name, value)}`;
      }
    }
  }

  onEvent(event: LogEvent): void {
    for (const channel of this.#channels) {
      if (!channelEnabled(channel, { kind: "event", target: event.target, name: "", level: event.level })) continue;
      // Laravel Cloud's socket isn't part of this slice; its channel is accepted and writes nowhere.
      if (channel.writer === undefined) continue;
      channel.writer(channel.format === "json" ? jsonLine(event, channel) : textLine(event, channel));
    }
  }

  /** `tracing`'s callsite interest: a channel's filter alone decides, before a line is built. */
  eventEnabled(level: Level, target: string): boolean {
    return this.#channels.some((channel) =>
      channelEnabled(channel, { kind: "event", target, name: "", level })
    );
  }

  /** A span callsite's interest: work spans are retained, operation spans never recorded. */
  spanEnabled(level: Level, target: string, name: string): boolean {
    return this.#channels.some((channel) =>
      channelEnabled(channel, { kind: "span", target, name, level })
    );
  }
}

/** Build the subscriber that `init_logging` installs, with the given writer per destination. */
export function buildSubscriber(
  config: LoggingConfig,
  writerFor: (destination: Destination) => LineWriter | undefined,
): Subscriber {
  const channels: Channel[] = config.channels.map((channelConfig) => ({
    destination: channelConfig.destination,
    directives: directivesOf(channelConfig.level ?? config.level),
    format: channelConfig.format ?? config.format,
    writer: writerFor(channelConfig.destination),
  }));
  return new ChannelSubscriber(channels);
}

/** The destinations `LOG_CHANNEL` lists (`Destination::name`). */
const DESTINATIONS = new Map<string, Destination>([
  ["stderr", "stderr"],
  ["stdout", "stdout"],
  ["daily", "daily"],
  ["laravel-cloud-socket", "laravel-cloud-socket"],
]);

/** `config/logging.rs::Logging::from_env`: the default level and format, and the channels that receive each line. */
export function loggingFromEnv(env: Record<string, string | undefined>): LoggingConfig {
  const level = parseLogLevel(env.RUST_LOG ?? env.LOG_LEVEL ?? "info");
  const formatValue = (env.LOG_FORMAT ?? "text").toLowerCase();
  if (formatValue !== "text" && formatValue !== "json") {
    throw new Error(`\`${env.LOG_FORMAT}\` isn't one of: text, json`);
  }
  const format: LogFormat = formatValue;

  let channels: LogChannelConfig[];
  if (env.LOG_CHANNEL === undefined) {
    channels = [{ destination: "stderr" }];
  } else {
    channels = env.LOG_CHANNEL
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "")
      .map((name) => {
        const destination = DESTINATIONS.get(name.toLowerCase());
        if (destination === undefined) {
          throw new Error(`\`${name}\` isn't one of: stderr, stdout, daily, laravel-cloud-socket`);
        }
        return destination;
      })
      .map((destination) => {
        // Each channel reads its level from its own variable, as `LogChannel::with_env_level` does.
        const key = `LOG_${destination.replaceAll("-", "_").toUpperCase()}_LEVEL`;
        return { destination, level: env[key] !== undefined ? parseLogLevel(env[key]!) : undefined };
      });
  }
  // `read_config` refuses two channels that write the same destination.
  for (let index = 0; index < channels.length; index++) {
    if (channels.slice(0, index).some((earlier) => earlier.destination === channels[index].destination)) {
      throw new Error(`the \`${channels[index].destination}\` log channel is configured twice`);
    }
  }

  const days = env.LOG_DAILY_DAYS !== undefined ? Number(env.LOG_DAILY_DAYS) : 14;
  return { level, format, channels, path: "storage/logs", days };
}

/** Keeps the logger writing until it's dropped, as `LogGuard` does. */
export interface LogGuard {
  close(): void;
}

/** `Application::init_logging`: install the logger built from the environment. */
export function initLogging(env: Record<string, string | undefined> = envFromProcess()): LogGuard {
  const config = loggingFromEnv(env);
  const subscriber = buildSubscriber(config, (destination) => writerFor(destination, config));
  setSubscriber(subscriber);
  return {
    close() {
      setSubscriber(undefined);
    },
  };
}

/** The process's environment, with a `.env` file's variables under it, as the application reads its settings. */
function envFromProcess(): Record<string, string | undefined> {
  if (onWorkers()) throw new Error("Workers logging is configured from env bindings, not .env or process.env");
  let file: NodeJS.Dict<string> = {};
  try {
    file = parseEnv(readFileSync(".env", "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { ...file, ...process.env };
}

/** One line, without the trailing newline `console` adds itself. */
function consoleLine(write: (line: string) => void): LineWriter {
  return (line) => {
    write(line.endsWith("\n") ? line.slice(0, -1) : line);
  };
}

/** Each destination's writer: standard error, standard output, or a daily file in `storage/logs`. */
function writerFor(destination: Destination, config: LoggingConfig): LineWriter | undefined {
  // Workers have no log directory. Every channel that would write a stream or a file goes to the console.
  if (onWorkers()) {
    switch (destination) {
      case "stdout":
        return consoleLine((line) => console.log(line));
      case "stderr":
      case "daily":
        return consoleLine((line) => console.error(line));
      default:
        return undefined;
    }
  }
  switch (destination) {
    case "stderr":
      return (line) => {
        process.stderr.write(line);
      };
    case "stdout":
      return (line) => {
        process.stdout.write(line);
      };
    case "daily": {
      mkdirSync(config.path, { recursive: true });
      return (line) => {
        const now = new Date();
        const pad = (value: number) => String(value).padStart(2, "0");
        const file = join(config.path, `laravel.${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}.log`);
        appendFileSync(file, line);
      };
    }
    // `Destination::LaravelCloudSocket` always writes JSON lines to Laravel Cloud's
    // socket, which this slice doesn't have; the channel parses and is skipped.
    default:
      return undefined;
  }
}
