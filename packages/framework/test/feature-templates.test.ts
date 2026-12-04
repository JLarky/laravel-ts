/**
 * Behaviour from `laravel-rust-0.1.4/tests/feature_templates.rs`.
 * minijinja is not ported; `sharedValue(name)` stands in for `feature(name)`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { Application } from "../src/foundation/index.ts";
import { ShareFeatures, sharedValue } from "../src/feature/index.ts";
import { Customer, configure, customer, request } from "./feature-support.ts";

function banner(): string {
  const parts: string[] = [];
  if (sharedValue("early_access")) parts.push("early");
  if (sharedValue("checkout-color") === "tart-orange") parts.push("orange");
  if (sharedValue("welcome_tour")) parts.push("tour");
  if (sharedValue("read_only")) parts.push("read-only");
  return parts.join(" ");
}

function app(): Application {
  return configure()
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/banner", () => new Response(banner()));
        route.get("/typo", () => new Response(String(sharedValue("early_acces"))));
        route.get("/dashed", () => new Response(String(sharedValue("early-access"))));
        route.get("/team", () => new Response(String(sharedValue("billing_v2"))));
        route.get("/limit", () => new Response(String(Number(sharedValue("upload-limit")) + 1)));
      }, [new ShareFeatures(Customer)]);
      routing.api((route) => {
        route.get("/banner", () => new Response(banner()));
      });
    })
    .create();
}

test("templates read the user's and application-wide flags", async () => {
  const application = app();
  const early = await request(application, "/banner", { user: customer(1) });
  assert.equal(early.status, 200);
  assert.equal(await early.text(), "early orange read-only");

  const regular = await request(application, "/banner", { user: customer(2) });
  assert.equal(await regular.text(), "read-only");

  const guest = await request(application, "/banner");
  assert.equal(await guest.text(), "tour read-only", "guest-aware flags run for guests");
});

test("a flag with a numeric value is a number in a template", async () => {
  const limit = await request(app(), "/limit");
  assert.equal(limit.status, 200);
  assert.equal(await limit.text(), "26");
});

test("a flag the application doesn't define fails the render", async () => {
  const application = app();
  const typo = await request(application, "/typo", { user: customer(1) });
  assert.equal(typo.status, 500);
  const typoBody = await typo.text();
  assert.match(typoBody, /unknown flag `early_acces`/);
  assert.doesNotMatch(typoBody, /did you mean/);

  const dashed = await request(application, "/dashed", { user: customer(1) });
  assert.equal(dashed.status, 500);
  assert.match(await dashed.text(), /unknown flag `early-access`, did you mean `early_access`\?/);

  const team = await request(application, "/team", { user: customer(1) });
  assert.equal(team.status, 500);
  assert.match(await team.text(), /the `billing_v2` flag isn(?:'|&#039;)t shared/);
});

test("feature without ShareFeatures names the middleware", async () => {
  const response = await request(app(), "/api/banner");
  assert.equal(response.status, 500);
  assert.match(await response.text(), /add `ShareFeatures::<User>::new\(\)` to the `web` group/);
});
