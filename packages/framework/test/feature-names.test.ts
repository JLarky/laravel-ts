/**
 * Behaviour from `laravel-rust-0.1.4/tests/feature_names.rs`.
 * Two features with one stored name stop every application from booting.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { Application } from "../src/foundation/index.ts";
import { flag } from "../src/feature/index.ts";

const redesign = flag("new-checkout", {
  name: "new-checkout",
  typeName: "feature_names::checkout::redesign",
  register: false,
  resolve: () => true,
});

const checkout = flag("new-checkout", {
  name: "new-checkout",
  typeName: "feature_names::billing::checkout",
  register: false,
  resolve: () => false,
});

test("features sharing a stored name stop the application from booting", async () => {
  const app = Application.configure()
    .forTesting()
    .withFlags([redesign.registration, checkout.registration])
    .create();

  await assert.rejects(
    () => app.boot(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      for (const expected of [
        "the features `",
        "`feature_names::billing::checkout`",
        "`feature_names::checkout::redesign`",
        'are all named `new-checkout`: give each its own `#[flag(name = "..")]`',
      ]) {
        assert.ok(error.message.includes(expected), `${expected}: ${error.message}`);
      }
      return true;
    },
  );
});
