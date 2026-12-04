import { App, Context } from "../src/foundation/context.ts";
import type { AppConfig } from "../src/foundation/config.ts";
import { Client } from "../src/client/client.ts";

export const testConfig: AppConfig = {
  env: "testing",
  url: "http://localhost",
  debug: true,
  key: undefined,
  database: {},
  host: "0.0.0.0",
  port: 8000,
};

export function appWithClient(config: AppConfig = testConfig): App {
  const app = new App(config);
  app.services.instance(Client, new Client(app));
  return app;
}

export function scope<T>(app: App, fn: () => T | Promise<T>): Promise<T> {
  return Promise.resolve(Context.create(app, undefined).scope(fn));
}