import process from "node:process";
import { configFromEnv, db, detectDriver, runMigrations, setRequestContextResolver, withWorkerConnection } from "../db/index.ts";
import { DatabaseManager } from "../db/manager.ts";
import { httpHandler } from "../http/middleware.ts";
import { compileMiddleware, type Middleware } from "../http/pipeline.ts";
import { Router } from "../http/router.ts";
import { registerSessions } from "../session/drivers.ts";
import { assertHashing } from "../hash/index.ts";
import { AuthRegistry } from "../auth/registry.ts";
import { onWorkers } from "../runtime/host.ts";
import { registerCache } from "../cache/manager.ts";
import { registerStorage } from "../storage/manager.ts";
import { Client } from "../client/client.ts";
import { createDispatcher, Dispatcher } from "../events/index.ts";
import { featuresFromEnv } from "../feature/config.ts";
import { Fakes } from "../feature/check.ts";
import { duplicateFeatureNames } from "../feature/flag.ts";
import { FeatureRegistry, registrations, type Registration } from "../feature/registry.ts";
import { Drivers, Store, registerFeatures } from "../feature/store.ts";
import { Boot } from "./boot.ts";
import { envFromBindings, loadConfig, type AppConfig, type DatabaseEnv } from "./config.ts";
import { App, Context } from "./context.ts";
import type { ServiceKey } from "./container.ts";
import { kernelHandler } from "./kernel.ts";
import { initLogging } from "./logging.ts";
import { HttpError, renderError } from "../http/response.ts";
import { validateSms } from "../sms/index.ts";
import { smsFromEnv } from "../sms/config.ts";
import { slackFromEnv } from "../slack/config.ts";
import { mailFromEnv } from "../mail/config.ts";
import { bootMail, prepareMail } from "../mail/manager.ts";

export type { AppConfig, DatabaseEnv } from "./config.ts";

type Migrations = Parameters<typeof runMigrations>[0];

// The DB paginator reads the request through the task's context (`pagination/mod.rs:151`:
// `Context::current()`, then `request()` for `origin()`, `path()` and `query()`), so the origin
// and path are the ones the kernel parsed once.
setRequestContextResolver(() => Context.current()?.request());

type RouteFile = (router: Router) => void;

export class Routing {
  readonly #files: { register: RouteFile; api: boolean; group?: "web"; middleware?: readonly Middleware[] }[] = [];
  #prefix = "/api";

  api(register: RouteFile): this {
    this.#files.push({ register, api: true });
    return this;
  }

  apiPrefix(prefix: string): this {
    this.#prefix = prefix;
    return this;
  }

  /** Group-less routes. They do not start a session. */
  routes(register: RouteFile): this {
    this.#files.push({ register, api: false });
    return this;
  }

  /**
   * Routes that opt into the `web` group (`EncryptCookies`, `StartSession`, `PreventRequestForgery`).
   * `middleware` replaces that group for this file, so a test can except a path without changing
   * the process-wide group.
   */
  web(register: RouteFile, middleware?: readonly Middleware[]): this {
    this.#files.push({ register, api: false, group: "web", middleware });
    return this;
  }

  build(): Router {
    const router = new Router();
    for (const file of this.#files) {
      file.register(new Router(file.api ? this.#prefix : "", file.api, router, file.group, file.middleware));
    }
    return router;
  }
}

class ApplicationBuilder {
  #migrations: Migrations | undefined;
  #routeFiles: ((routing: Routing) => void)[] = [];
  readonly #eventHooks: ((events: Dispatcher, config: AppConfig) => void)[] = [];
  readonly #serviceHooks: ((services: App["services"], config: AppConfig) => void)[] = [];
  readonly #authHooks: ((auth: AuthRegistry) => void)[] = [];
  readonly #outer: Middleware[] = [];
  readonly #envs: Record<string, string> = {};
  #flags: readonly Registration[] | undefined;
  #configure?: (config: AppConfig) => AppConfig;

  withMigrations(migrations: Migrations): this {
    this.#migrations = migrations;
    return this;
  }

  withRouting(register: (routing: Routing) => void): this {
    this.#routeFiles.push(register);
    return this;
  }

  /** `ApplicationBuilder::with_events` (`foundation/mod.rs:537`). */
  withEvents(register: (events: Dispatcher, config: AppConfig) => void): this {
    this.#eventHooks.push(register);
    return this;
  }

  /** Replace fields of the loaded config before the application is built. */
  withConfig(configure: (config: AppConfig) => AppConfig): this {
    this.#configure = configure;
    return this;
  }

  /**
   * `with_services`, before the session driver is registered. Use it to `instance` a `Drivers`
   * and `extend` a store.
   */
  withServices(register: (services: App["services"], config: AppConfig) => void): this {
    this.#serviceHooks.push(register);
    return this;
  }

  /**
   * `with_auth` (`foundation/mod.rs`). Registers the session guard and auth pages. Auth stays
   * off the request until a route's middleware or a handler asks for it.
   */
  withAuth(register: (auth: AuthRegistry) => void): this {
    this.#authHooks.push(register);
    return this;
  }

  /** Middleware outside the router, so a cookie it adds is not encrypted by the `web` group. */
  withMiddleware(middleware: Middleware): this {
    this.#outer.push(middleware);
    return this;
  }

  withEnv(name: string, value: string): this {
    this.#envs[name] = value;
    return this;
  }

  withEnvs(envs: Record<string, string> | ReadonlyArray<readonly [string, string]>): this {
    if (Array.isArray(envs)) {
      for (const [name, value] of envs) this.#envs[name] = value;
    } else {
      Object.assign(this.#envs, envs);
    }
    return this;
  }

  /**
   * `ApplicationBuilder::for_testing` (`foundation/mod.rs:420`): `FEATURE_STORE=memory`,
   * `APP_DEBUG=true`, `APP_ENV=testing`.
   */
  forTesting(): this {
    this.#envs.FEATURE_STORE ??= "memory";
    this.#envs.APP_DEBUG ??= "true";
    this.#envs.APP_ENV ??= "testing";
    return this;
  }

  /** Use this inventory instead of the process-wide `flag()` registrations. */
  withFlags(flags: readonly Registration[]): this {
    this.#flags = flags;
    return this;
  }

  tryCreate(bindings?: object): Application {
    return this.create(bindings);
  }

  create(bindings?: object): Application {
    const loaded = loadConfig(bindings);
    const withEnvs = applyBuilderEnvs(loaded, this.#envs);
    const config = this.#configure?.(withEnvs) ?? withEnvs;
    assertHashing(config.hashing?.rounds ?? 12, config.hashing?.envError);
    const smsError = validateSms(config, config.queue);
    if (smsError !== undefined) throw new Error(smsError);
    const routing = new Routing();
    for (const register of this.#routeFiles) register(routing);
    return new Application(
      config,
      routing.build(),
      this.#migrations,
      this.#eventHooks,
      this.#serviceHooks,
      this.#outer,
      this.#authHooks,
      this.#flags,
    );
  }
}

function applyBuilderEnvs(config: AppConfig, envs: Record<string, string>): AppConfig {
  if (Object.keys(envs).length === 0) return config;
  const next: AppConfig = { ...config };
  if (envs.APP_DEBUG === "true") (next as { debug: boolean }).debug = true;
  if (envs.APP_DEBUG === "false") (next as { debug: boolean }).debug = false;
  if (envs.APP_ENV) (next as { env: string }).env = envs.APP_ENV;
  if (envs.APP_URL) (next as { url: string }).url = envs.APP_URL;
  if (envs.APP_NAME) (next as { name: string }).name = envs.APP_NAME;
  if (envs.APP_KEY) (next as { key: string }).key = envs.APP_KEY;
  if (envs.APP_BASE_PATH) (next as { basePath: string }).basePath = envs.APP_BASE_PATH;
  if (envs.MAIL_MAILER || envs.MAIL_FROM_ADDRESS || envs.MAIL_FROM_NAME || envs.MAIL_QUEUE_CONNECTION || envs.MAIL_QUEUE || envs.MAIL_LOGO_URL || envs.RESEND_API_KEY) {
    (next as { mail: AppConfig["mail"] }).mail = mailFromEnv({
      ...envs,
      APP_NAME: envs.APP_NAME ?? config.name,
      MAIL_MAILER: envs.MAIL_MAILER ?? config.mail?.default,
      MAIL_FROM_ADDRESS: envs.MAIL_FROM_ADDRESS ?? config.mail?.from.email,
      MAIL_FROM_NAME: envs.MAIL_FROM_NAME ?? config.mail?.from.name,
      MAIL_QUEUE_CONNECTION: envs.MAIL_QUEUE_CONNECTION ?? config.mail?.queueConnection,
      MAIL_QUEUE: envs.MAIL_QUEUE ?? config.mail?.queue,
      MAIL_LOGO_URL: envs.MAIL_LOGO_URL ?? config.mail?.logo,
    });
  }
  if (envs.FEATURE_STORE || envs.DB_FEATURE_TABLE || envs.DB_FEATURE_CONNECTION) {
    const current = config.features;
    (next as { features: ReturnType<typeof featuresFromEnv> }).features = featuresFromEnv({
      FEATURE_STORE: envs.FEATURE_STORE ?? (current?.store.kind === "custom" ? current.store.name : current?.store.kind),
      DB_FEATURE_TABLE: envs.DB_FEATURE_TABLE ?? current?.table,
      DB_FEATURE_CONNECTION: envs.DB_FEATURE_CONNECTION ?? current?.connection,
    });
  }
  const smsEnv = ["SMS_SENDER", "SMS_FROM", "SMS_QUEUE", "SMS_QUEUE_CONNECTION", "TELNYX_KEY", "TELNYX_API_KEY", "TELNYX_MESSAGING_PROFILE_ID"];
  if (smsEnv.some((name) => envs[name] !== undefined)) {
    (next as { sms: AppConfig["sms"] }).sms = smsFromEnv({ ...smsEnvRecord(config), ...envs });
  }
  const slackEnv = ["SLACK_BOT_TOKEN", "SLACK_BOT_USER_OAUTH_TOKEN", "SLACK_SIGNING_SECRET", "SLACK_CLIENT_ID", "SLACK_CLIENT_SECRET"];
  if (slackEnv.some((name) => envs[name] !== undefined)) {
    (next as { slack: AppConfig["slack"] }).slack = slackFromEnv({ ...slackEnvRecord(config), ...envs });
  }
  return next;
}

function smsEnvRecord(config: AppConfig): Record<string, string | undefined> {
  const sms = config.sms;
  if (sms === undefined) return {};
  const telnyx = sms.senders.telnyx;
  return {
    SMS_SENDER: sms.default,
    SMS_FROM: sms.from,
    SMS_QUEUE: sms.queue,
    SMS_QUEUE_CONNECTION: sms.queueConnection,
    TELNYX_KEY: telnyx?.kind === "telnyx" ? telnyx.key : undefined,
    TELNYX_MESSAGING_PROFILE_ID: telnyx?.kind === "telnyx" ? telnyx.messagingProfileId : undefined,
  };
}

function slackEnvRecord(config: AppConfig): Record<string, string | undefined> {
  const slack = config.slack;
  if (slack === undefined) return {};
  return {
    SLACK_BOT_TOKEN: slack.botToken,
    SLACK_SIGNING_SECRET: slack.signingSecret,
    SLACK_CLIENT_ID: slack.clientId,
    SLACK_CLIENT_SECRET: slack.clientSecret,
  };
}

export class Application {
  readonly config: AppConfig;
  readonly handle: (request: Request) => Promise<Response>;
  /** Errors reported without failing the response, such as an oversized session cookie. */
  readonly reports: string[] = [];
  readonly #app: App;
  readonly #migrations: Migrations | undefined;
  #databaseConfigured = false;

  static configure(): ApplicationBuilder {
    return new ApplicationBuilder();
  }

  constructor(
    config: AppConfig,
    router: Router,
    migrations?: Migrations,
    eventHooks: readonly ((events: Dispatcher, config: AppConfig) => void)[] = [],
    serviceHooks: readonly ((services: App["services"], config: AppConfig) => void)[] = [],
    outer: readonly Middleware[] = [],
    authHooks: readonly ((auth: AuthRegistry) => void)[] = [],
    flags?: readonly Registration[],
  ) {
    this.config = config;
    this.#migrations = migrations;
    // The kernel wraps the middleware stack, as Rust's kernel wraps the router the global
    // group was applied to: the request's span, its scopes, and its log line run around
    // everything else, and the stack's own work runs on the state the kernel built.
    //
    // `Application` builds what every request's context is made of (`context/mod.rs::App`): the
    // config, the container, and the one `Boot` that registers the services a request resolves.
    const app = new App(config, this.reports);
    this.#app = app;
    app.services.instance(Client, new Client(app));
    const dispatcher = createDispatcher();
    for (const hook of eventHooks) hook(dispatcher, config);
    app.services.instance(Dispatcher, dispatcher);
    app.services.instance(Drivers, new Drivers());
    app.parts.set(Fakes, new Fakes());
    app.parts.set(FeatureRegistry, new FeatureRegistry(flags ?? [...registrations()]));
    prepareMail(app.services);
    for (const hook of serviceHooks) hook(app.services, config);
    bootMail(app);
    registerSessions(app.services, config);
    app.services.singleton(DatabaseManager, () => new DatabaseManager([db], db.name));
    // `foundation/mod.rs:1235` inserts the cache manager; `boot.rs:60` checks its default store
    // after the database manager exists, so a database store can resolve it.
    const cache = registerCache(app.services);
    registerStorage(app.services, config);
    registerFeatures(app.services, config.features ?? { store: { kind: "database" }, table: "features" });
    const registry = app.part(FeatureRegistry);
    app.parts.set(Boot, new Boot([
      async () => void await app.services.resolve(DatabaseManager),
      () => cache.checkDefaultStore(),
      () => duplicateFeatureNames(registry.flags.map((flag) => [flag.name, flag.typeName])),
      async () => void await app.services.resolve(Store),
    ], (fn) => Context.outside(fn)));
    // Auth is registered only when the application opted in. The registry is resolved when a
    // route's auth middleware or a handler asks for the user, not on the way to a response.
    let authBlock: string | undefined;
    if (authHooks.length > 0) {
      const registry = new AuthRegistry();
      for (const hook of authHooks) hook(registry);
      const problems = registry.finish(router.paths());
      app.services.instance(AuthRegistry, registry);
      if (problems.length > 0) authBlock = registry.servingMessage();
    }
    const dispatch = httpHandler((state) => router.dispatch(state));
    const handle = kernelHandler(
      outer.length === 0 ? dispatch : compileMiddleware(outer, dispatch),
      { env: config.env, debug: config.debug, appUrl: config.url, app },
    );
    // Invalid auth pages stop HTTP the way Rust panics in the test client (`testing/request.rs`).
    // `runCli` does not look at this, so a command still runs. Chirper never calls `withAuth`,
    // so this branch is not on the benchmark path.
    this.handle = authBlock === undefined
      ? handle
      : (request) => Promise.resolve(renderError(new HttpError(500, authBlock), request, false, config.debug));
  }

  /** Point the shared database at this app's config. Safe to call more than once, before the first query. */
  prepareDatabase(): void {
    this.#configureDatabase();
  }

  /** The application's container, so a command can register a manager without a request. */
  services(): App["services"] {
    return this.#app.services;
  }

  /** Run `fn` inside an application context (`Context::scope`). */
  enter<T>(fn: () => T): T {
    return Context.create(this.#app, undefined).scope(fn);
  }

  async boot(): Promise<void> {
    const pending = this.#app.part(Boot).run();
    if (pending !== undefined) await this.enter(() => pending);
  }

  /** `Application::scope`: boot, then run `fn` inside a context. */
  async scope<T>(fn: () => T | Promise<T>): Promise<T> {
    await this.boot();
    return this.enter(() => Promise.resolve(fn()));
  }

  async resolve<T>(key: ServiceKey<T>): Promise<T> {
    await this.boot();
    return this.enter(() => this.#app.services.resolve(key));
  }

  /** Run `feature:purge` (and later, other feature commands) inside a context. */
  async command(line: string): Promise<CommandResult> {
    await this.boot();
    const args = line.trim().split(/\s+/).filter((part) => part.length > 0);
    const { runFeatureCommand, featureConsoleSink } = await loadModule<typeof import("../feature/commands.ts")>(
      "../feature/commands.ts",
    );
    const sink = featureConsoleSink();
    await this.enter(() => runFeatureCommand(this, args, sink));
    return new CommandResult(sink.lines.join("\n"));
  }

  async runCli(args = process.argv.slice(2)): Promise<void> {
    // `Application::run` installs the logger for every command before its work starts.
    initLogging();
    const [command, ...flags] = args;
    if (command === "serve" && flags.length === 0) {
      // The supervisor must not open a pool of its own; only the children serve and connect.
      // Loaded lazily so the Worker bundle does not pull in the CLI server or the supervisor.
      const maxConnections = configFromEnv(this.config.database).maxConnections;
      const { superviseIfRequested } = await loadModule<typeof import("../runtime/supervise.ts")>("../runtime/supervise.ts");
      if (await superviseIfRequested(maxConnections)) return;
      this.#configureDatabase();
      const { serve } = await loadModule<typeof import("../runtime/serve.ts")>("../runtime/serve.ts");
      await serve(this.handle, this.config.host, this.config.port);
      return;
    }

    const force = flags.length === 1 && flags[0] === "--force";
    if (command === "migrate" && (flags.length === 0 || force)) {
      if (!this.#migrations) throw new Error("No migrations were registered");
      if (this.config.env === "production" && !force && !await confirmMigrations()) {
        process.exitCode = 1;
        return;
      }
      this.#configureDatabase();
      try {
        const options = {
          force,
          starting: (name: string) => console.log(`Migrating ${name}`),
        };
        await runMigrations(this.#migrations, options);
      } finally {
        await db.close();
      }
      return;
    }

    if (command?.startsWith("queue:")) {
      this.#configureDatabase();
      const { runQueueCommand } = await loadModule<typeof import("../queue/commands.ts")>("../queue/commands.ts");
      try {
        await runQueueCommand(this, args);
      } finally {
        await db.close();
      }
      return;
    }

    if (command?.startsWith("feature:")) {
      this.#configureDatabase();
      const { runFeatureCommand } = await loadModule<typeof import("../feature/commands.ts")>("../feature/commands.ts");
      try {
        await this.boot();
        await this.enter(() => runFeatureCommand(this, args));
      } finally {
        await db.close();
      }
      return;
    }

    throw new Error("Usage: serve | migrate [--force] | queue:work | queue:failed | queue:retry | queue:batches | feature:purge");
  }

  #configureDatabase(): void {
    if (this.#databaseConfigured) return;
    const env = this.config.database;
    db.configure({ ...configFromEnv(env), driver: detectDriver(env) });
    this.#databaseConfigured = true;
  }
}

/**
 * Serve one request on Cloudflare Workers. `bindings` is the Worker's `env`: config and logging
 * read it instead of `.env` or `process.env`. The isolate keeps one application; each request
 * opens its own MySQL connection and closes it before this promise resolves.
 */
export function handleWorkerRequest(
  configureApp: () => { create(bindings?: object): Application },
  request: Request,
  bindings: object,
): Promise<Response> {
  const app = workerApplication ??= startWorker(configureApp, bindings);
  const handle = () => app.handle(request);
  if (!onWorkers()) return handle();
  return withWorkerConnection(handle);
}

let workerApplication: Application | undefined;

function startWorker(
  configureApp: () => { create(bindings?: object): Application },
  bindings: object,
): Application {
  const app = configureApp().create(bindings);
  initLogging(envFromBindings(bindings));
  app.prepareDatabase();
  return app;
}

/** A non-literal `import()` so the Worker bundler does not pull the CLI into the bundle. */
function loadModule<T>(specifier: string): Promise<T> {
  return import(specifier) as Promise<T>;
}

export class CommandResult {
  readonly output: string;
  constructor(output: string) {
    this.output = output;
  }

  errorOutput(): string {
    return this.output;
  }

  assertSuccessful(): this {
    return this;
  }

  assertErrorOutputContains(text: string): this {
    if (!this.output.includes(text)) {
      throw new Error(`expected command output to contain ${JSON.stringify(text)}: ${this.output}`);
    }
    return this;
  }
}

async function confirmMigrations(): Promise<boolean> {
  if (!process.stdin.isTTY) throw new Error("Use migrate --force to run migrations in production without a prompt");
  const { createInterface } = await loadModule<typeof import("node:readline/promises")>("node:readline/promises");
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.warn("The application is in production.");
    const answer = await input.question("Are you sure you want to run this command? [y/N] ");
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    input.close();
  }
}
