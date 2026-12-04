/**
 * Behaviour from `laravel-rust-0.1.4/tests/feature.rs`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { Application } from "../src/foundation/index.ts";
import { HttpError } from "../src/http/index.ts";
import {
  Global,
  MemoryStore,
  ScopeKey,
  StoredValues,
  activate,
  activateWith,
  active,
  all,
  allAreActive,
  authenticatableKey,
  deactivate,
  defined,
  everyone,
  fake,
  fakeUsing,
  find,
  forget,
  guest,
  inactive,
  load,
  optionalFeatures,
  someAreActive,
  value,
  featureDrivers,
  type FeatureStore,
} from "../src/feature/index.ts";
import {
  Billing,
  ButtonColor,
  Member,
  Organization,
  PlansBuilt,
  Team,
  addContextValue,
  announcement,
  app,
  billingPortal,
  billingV2,
  configure,
  customer,
  enterpriseBilling,
  holidayBanner,
  maintenanceBanner,
  newApi,
  newCheckout,
  purchaseButton,
  request,
  resolutions,
  singleSignOn,
  ticket,
} from "./feature-support.ts";

function byName(name: string) {
  const flag = find(name);
  if (flag === undefined) throw new Error(`\`${name}\` is defined`);
  return flag;
}

test("the first value is stored and reused across requests", async () => {
  const application = app();
  for (const [member, expected] of [["2", "true"], ["2", "true"], ["3", "false"], ["3", "false"]] as const) {
    const response = await request(application, "/api/new-api", { headers: { "x-member": member } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), expected);
  }
  assert.equal(await resolutions(application), 2, "one resolution per member");
});

test("guests have scoped features inactive without running them", async () => {
  const application = app();
  const unseen = await request(application, "/api/new-api");
  assert.equal(unseen.status, 200);
  assert.equal(await unseen.text(), "false");

  const [color, holiday] = await application.scope(async () => {
    const features = guest(Member);
    return [await features.value(purchaseButton), await features.active(holidayBanner)] as const;
  });
  assert.equal(color, undefined);
  assert.equal(holiday, true, "a feature that takes Option<Member> runs for guests");
  assert.equal(await resolutions(application), 1, "only the guest-aware feature ran");
  assert.equal(
    await application.scope(async () => new Member(4).features().active(holidayBanner)),
    false,
    "members keep their own value",
  );

  await application.scope(async () => guest(Member).deactivate(holidayBanner));
  assert.equal(
    await application.scope(async () => guest(Member).active(holidayBanner)),
    false,
    "every guest shares one stored value",
  );

  await assert.rejects(
    () => application.scope(async () => guest(Member).activate(newApi)),
    (error: unknown) => {
      assert.ok(error instanceof HttpError);
      assert.match(error.message, /can't change the `new_api` feature for a guest/);
      return true;
    },
  );
});

test("application-wide features have one value", async () => {
  const application = app();
  for (let i = 0; i < 3; i++) {
    assert.equal(await application.scope(async () => active(maintenanceBanner)), true);
  }
  assert.equal(await resolutions(application), 1);

  await application.scope(async () => deactivate(maintenanceBanner));
  assert.equal(await application.scope(async () => value(maintenanceBanner)), false);

  await application.scope(async () => forget(maintenanceBanner));
  assert.equal(await application.scope(async () => active(maintenanceBanner)), true);
  assert.equal(await resolutions(application), 2, "a forgotten feature resolves again");
});

test("rich values round trip and none is inactive", async () => {
  const application = app();
  const [color, isActive] = await application.scope(async () => {
    const member = new Member(1);
    return [await member.features().value(purchaseButton), await member.features().active(purchaseButton)] as const;
  });
  assert.equal(color, ButtonColor.SeafoamGreen);
  assert.equal(isActive, true);

  const fresh = await application.scope(async () => new Member(1).features().value(purchaseButton));
  assert.equal(fresh, ButtonColor.SeafoamGreen, "a new context reads the stored value");
  assert.equal(await application.scope(async () => new Member(7).features().active(purchaseButton)), false);
  assert.equal(await application.scope(async () => new Member(7).features().value(purchaseButton)), undefined);
  assert.equal(await resolutions(application), 2);
});

test("before hooks override the stored value or fall through", async () => {
  const application = app();
  assert.equal(await application.scope(async () => new Member(2).features().active(newCheckout)), true);

  const paused = (id: number) =>
    application.scope(async () => {
      addContextValue("checkout-paused", true);
      return new Member(id).features().active(newCheckout);
    });
  assert.equal(await paused(2), false, "the hook overrides the stored `true`");
  assert.equal(await paused(1), true);
  assert.equal(
    await application.scope(async () => new Member(2).features().active(newCheckout)),
    true,
    "the stored value outlives the hook",
  );
});

test("activation snapshots borrowed typed and dynamic values", async () => {
  const application = app();
  await application.scope(async () => {
    const member = new Member(1);
    await member.features().activateWith(purchaseButton, ButtonColor.BlueSapphire);
    assert.equal(await member.features().value(purchaseButton), ButtonColor.BlueSapphire);

    await everyone().activateWith(purchaseButton, ButtonColor.TartOrange);
    assert.equal(await member.features().value(purchaseButton), ButtonColor.TartOrange);

    let text = "Scheduled maintenance";
    await activateWith(announcement, text);
    text = "";
    assert.equal(await value(announcement), "Scheduled maintenance");
    await activateWith(byName("announcement"), "All clear");
    assert.equal(await value(announcement), "All clear");
    await everyone().activateWith(byName("announcement"), "Updated");
    assert.equal(await value(announcement), "Updated");
  });
  assert.equal(
    await application.scope(async () => new Member(1).features().value(purchaseButton)),
    ButtonColor.TartOrange,
  );
});

test("activate, deactivate, and forget change the stored value", async () => {
  const application = app();
  await application.scope(async () => {
    const member = new Member(3);
    assert.equal(await member.features().active(newApi), false);
    await member.features().activate(newApi);
    assert.equal(await member.features().active(newApi), true, "writes update this context");
  });
  assert.equal(await application.scope(async () => new Member(3).features().active(newApi)), true);

  await application.scope(async () =>
    new Member(1).features().activateWith(purchaseButton, ButtonColor.TartOrange),
  );
  assert.equal(
    await application.scope(async () => new Member(1).features().value(purchaseButton)),
    ButtonColor.TartOrange,
  );

  await application.scope(async () => {
    const member = new Member(1);
    await member.features().deactivate(purchaseButton);
    assert.equal(await member.features().value(purchaseButton), undefined);
    await member.features().forget(purchaseButton);
  });
  assert.equal(
    await application.scope(async () => new Member(1).features().value(purchaseButton)),
    ButtonColor.SeafoamGreen,
    "a forgotten feature resolves again",
  );
  assert.equal(await resolutions(application), 2);
});

test("everyone changes only stored values and forget purges", async () => {
  const application = app();
  const isActive = (id: number) => application.scope(async () => new Member(id).features().active(newApi));
  for (const id of [1, 3]) assert.equal(await isActive(id), false);

  await application.scope(async () => {
    const member = new Member(1);
    assert.equal(await member.features().active(newApi), false);
    await everyone().activate(newApi);
    assert.equal(await member.features().active(newApi), true, "the context's memo is dropped");
  });
  assert.equal(await isActive(3), true);
  assert.equal(await isActive(5), false, "scopes without a stored value still resolve");
  assert.equal(await resolutions(application), 3);

  await application.scope(async () => everyone().forget(newApi));
  assert.equal(await isActive(3), false);
  assert.equal(await resolutions(application), 4, "every scope resolves again");
});

test("loading fills the memo so later checks skip the store", async () => {
  const application = app();
  const members = [1, 2, 3].map((id) => new Member(id));
  await application.scope(async () => new Member(2).features().active(newApi));

  await application.scope(async () => {
    await load(newApi, members);
    assert.equal(await resolutions(application), 3, "stored values are read, missing ones resolved");
    await application.scope(async () => everyone().forget(newApi));
    for (const member of members) {
      assert.equal(await member.features().active(newApi), member.id === 2);
    }
    assert.equal(await resolutions(application), 3, "checks after loading don't resolve again");
  });
});

test("loading respects fakes, before hooks, and duplicate scopes", async () => {
  const store = new SharedStore();
  const application = configure()
    .withEnv("FEATURE_STORE", "shared")
    .withServices((services) => {
      featureDrivers(services).extend("shared", () => store);
    })
    .create();
  const members = [new Member(1), new Member(1), new Member(2)];

  await application.scope(async () => load(newApi, members));
  assert.equal(await resolutions(application), 2, "duplicate scopes resolve once");
  await application.scope(async () => load(newApi, members));
  assert.equal(await resolutions(application), 2, "stored duplicate scopes don't re-resolve");

  await application.scope(async () => {
    addContextValue("checkout-paused", true);
    await load(newCheckout, members);
  });
  assert.equal(store.value("new_checkout", 1), undefined, "before hook skipped the store");
  assert.equal(store.value("new_checkout", 2), undefined, "before hook skipped the store");

  const fresh = [new Member(10), new Member(11)];
  await application.scope(async () => {
    fake(purchaseButton, ButtonColor.TartOrange);
    await load(purchaseButton, fresh);
    fakeUsing(purchaseButton, () => undefined);
    await load(purchaseButton, fresh);
  });
  assert.equal(await resolutions(application), 2, "fakes don't run the resolver");
  assert.equal(store.value("purchase-button", 10), undefined, "fakes don't write the store");
  assert.equal(store.value("purchase-button", 11), undefined, "fakes don't write the store");
});

test("all lists the features of one scope type by stored name", async () => {
  const application = app();
  const member = await application.scope(async () => new Member(2).features().all());
  assert.deepEqual(member, {
    holiday_banner: false,
    new_api: true,
    new_checkout: true,
    "purchase-button": "seafoam-green",
    ticket: 4,
  });

  const team = await application.scope(async () => new Team(2).features().all());
  assert.deepEqual(team, { billing_v2: false });
  const applicationWide = await application.scope(async () => all());
  assert.deepEqual(applicationWide, {
    announcement: false,
    maintenance_banner: true,
    read_only: true,
    "upload-limit": 25,
  });
  const guestCustomer = await application.scope(async () => {
    const { Customer } = await import("./feature-support.ts");
    return guest(Customer).all();
  });
  assert.deepEqual(guestCustomer, {
    "checkout-color": false,
    early_access: false,
    welcome_tour: true,
  });
});

test("users have features without scope code", async () => {
  const application = app();
  const early = await request(application, "/early-access", { user: customer(1) });
  assert.equal(await early.text(), "true");
  const regular = await request(application, "/early-access", { user: customer(2) });
  assert.equal(await regular.text(), "false");
});

test("a user's key holds its id as written", () => {
  class Admin {
    readonly id: string;
    constructor(id: string) {
      this.id = id;
    }
    featureKey() {
      return authenticatableKey("Admin", this.id);
    }
  }
  assert.equal(new Admin("ops").featureKey().asStr(), "Admin|ops");
});

test("require_feature answers 400 unless every feature is active", async () => {
  const application = app();
  const ok = await request(application, "/servers", { user: customer(1) });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "servers");

  const denied = await request(application, "/servers", { user: customer(2) });
  assert.equal(denied.status, 400);
  assert.match(await denied.text(), /Bad Request/);
  assert.equal((await request(application, "/servers")).status, 400);

  assert.equal((await request(application, "/tour")).status, 200);
  const tour = await request(application, "/tour", {
    user: customer(1),
    headers: { accept: "application/json" },
  });
  assert.equal(tour.status, 400);
  assert.deepEqual(await tour.json(), { message: "The `welcome_tour` feature isn't active." });

  await application.scope(async () => deactivate(maintenanceBanner));
  const maintenance = await request(application, "/servers", {
    user: customer(1),
    headers: { accept: "application/json" },
  });
  assert.equal(maintenance.status, 400);
  assert.deepEqual(await maintenance.json(), { message: "The `maintenance_banner` feature isn't active." });
});

test("require_feature can respond with a handler instead", async () => {
  const application = app();
  const ok = await request(application, "/early", {
    method: "POST",
    user: customer(1),
    headers: { "x-plan": "basic" },
  });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "servers");

  const upgrade = await request(application, "/early", {
    method: "POST",
    user: customer(2),
    headers: { "x-plan": "basic" },
  });
  assert.equal(upgrade.status, 402);
  assert.equal(await upgrade.text(), "upgrade from basic, 1 plans");

  const guestEarly = await request(application, "/early", { method: "POST", headers: { "x-plan": "guest" } });
  assert.equal(guestEarly.status, 402);
});

test("injected services are resolved only when the function runs", async () => {
  const application = app();
  const enterprise = (id: number) =>
    application.scope(async () => new Organization(id).features().active(enterpriseBilling));
  const plansBuilt = async () => (await application.resolve(PlansBuilt)).count;

  assert.equal(await enterprise(1), true);
  assert.equal(await enterprise(2), false);
  assert.equal(await plansBuilt(), 2, "each first check builds `Plans`");
  assert.equal(await enterprise(1), true, "a new context reads the stored value");
  assert.equal(await plansBuilt(), 2, "a stored value doesn't build `Plans`");
});

test("a missing service fails the check naming the feature", async () => {
  await assert.rejects(
    () => app().scope(async () => new Organization(1).features().active(singleSignOn)),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /injecting `single_sign_on` failed/);
      return true;
    },
  );
});

test("a failed service keeps its status and headers when a feature injects it", async () => {
  const application = Application.configure()
    .forTesting()
    .withServices((services) => {
      services.transient(Billing, () => {
        throw new HttpError(503, "Billing is down.").withHeader("retry-after", "60");
      });
    })
    .withRouting((routing) => {
      routing.routes((route) => {
        route.get("/billing", async () => {
          const active = await new Organization(1).features().active(billingPortal);
          return new Response(String(active));
        });
      });
    })
    .create();

  const response = await request(application, "/billing");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "60");
});

test("fakes pin values for every scope", async () => {
  const application = app();
  await application.scope(async () => {
    fake(newApi, true);
    fake(purchaseButton, ButtonColor.TartOrange);
  });
  assert.equal(await (await request(application, "/api/new-api", { headers: { "x-member": "3" } })).text(), "true");
  assert.equal(await (await request(application, "/api/new-api")).text(), "true");
  assert.equal(
    await application.scope(async () => new Member(7).features().value(purchaseButton)),
    ButtonColor.TartOrange,
  );
  assert.equal(await resolutions(application), 0);
});

test("closure fakes give scopes their own values", async () => {
  const application = app();
  await application.scope(async () => {
    fakeUsing(newApi, (member) => (member as Member).id === 3);
    fakeUsing(holidayBanner, (member) => (member as Member | undefined)?.id === 5);
    fakeUsing(purchaseButton, (member) => ((member as Member).id === 4 ? ButtonColor.BlueSapphire : undefined));
    fakeUsing(maintenanceBanner, () => false);
  });
  assert.equal(await (await request(application, "/api/new-api", { headers: { "x-member": "3" } })).text(), "true");
  assert.equal(await (await request(application, "/api/new-api", { headers: { "x-member": "2" } })).text(), "false");
  assert.equal(await (await request(application, "/api/new-api")).text(), "false");
  const values = await application.scope(async () => [
    await new Member(5).features().active(holidayBanner),
    await guest(Member).active(holidayBanner),
    await new Member(4).features().value(purchaseButton),
    await new Member(2).features().value(purchaseButton),
    await active(maintenanceBanner),
  ]);
  assert.deepEqual(values, [true, false, ButtonColor.BlueSapphire, undefined, false]);
  assert.equal(await resolutions(application), 0);
});

test("concurrent first checks agree on one stored value", async () => {
  const application = app();
  const tickets = await Promise.all(
    Array.from({ length: 8 }, () => application.scope(async () => new Member(1).features().value(ticket))),
  );
  const resolved = await resolutions(application);
  assert.ok(resolved > 1, "the checks overlapped");
  assert.ok(tickets.every((drawn) => drawn === tickets[0]), String(tickets));
  assert.equal(await application.scope(async () => new Member(1).features().value(ticket)), tickets[0]);
  assert.equal(await resolutions(application), resolved, "the agreed value is stored");
});

test("purge deletes stored values by name", async () => {
  const application = app();
  const storeAll = () =>
    application.scope(async () => {
      const member = new Member(2);
      await member.features().active(newApi);
      await member.features().active(purchaseButton);
      return active(maintenanceBanner);
    });
  await storeAll();
  const resolved = await resolutions(application);

  const purged = await application.command("feature:purge new_api purchase-button");
  purged.assertSuccessful();
  purged.assertErrorOutputContains(
    "Feature store `memory` only reaches this process, so other processes keep their values.",
  );
  purged.assertErrorOutputContains("2 features purged.");
  await storeAll();
  assert.equal(await resolutions(application), resolved + 2, "both resolve again");

  (await application.command("feature:purge --except new_api"))
    .assertSuccessful()
    .assertErrorOutputContains("2 features purged.");
  await storeAll();
  assert.equal(await resolutions(application), resolved + 4);

  (await application.command("feature:purge --except-defined"))
    .assertSuccessful()
    .assertErrorOutputContains("No features to purge.");

  (await application.command("feature:purge maintenance_banner"))
    .assertSuccessful()
    .assertErrorOutputContains("Feature `maintenance_banner` purged.");
  (await application.command("feature:purge new_api new_api"))
    .assertSuccessful()
    .assertErrorOutputContains("Feature `new_api` purged.");
  (await application.command("feature:purge"))
    .assertSuccessful()
    .assertErrorOutputContains("Feature `purchase-button` purged.");
  (await application.command("feature:purge"))
    .assertSuccessful()
    .assertErrorOutputContains("No features to purge.");

  const unknown = await application.command("feature:purge no_such new_api");
  unknown.assertSuccessful();
  unknown.assertErrorOutputContains("Feature `no_such` isn't defined or stored.");
  unknown.assertErrorOutputContains("Feature `new_api` purged.");
  (await application.command("feature:purge purchase_button"))
    .assertSuccessful()
    .assertErrorOutputContains("Feature `purchase_button` isn't defined or stored. Did you mean `purchase-button`?");
  assert.ok(!unknown.errorOutput().includes("`no_such` purged"), unknown.errorOutput());
});

test("flags found by name change a user's value", async () => {
  const application = app();
  const named = byName("new_api");
  await application.scope(async () => new Member(3).features().activate(named));
  assert.equal(await application.scope(async () => new Member(3).features().active(newApi)), true);
  assert.equal(await application.scope(async () => new Member(3).features().value(named)), true);

  await application.scope(async () => new Member(3).features().deactivate(named));
  assert.equal(await application.scope(async () => new Member(3).features().active(named)), false);
  assert.equal(await resolutions(application), 0, "writes by name store without resolving");
});

test("find knows only defined names", () => {
  assert.equal(find("retired"), undefined);
  assert.equal(find("purchase_button"), undefined, "the stored name, not the function's");
  const button = byName("purchase-button");
  assert.equal(button.name(), "purchase-button");
  assert.equal(button.isRich(), true);
  assert.equal(button.isFor(Member), true);
  assert.equal(button.isFor(Team), false);
  assert.equal(byName("new_api").isRich(), false);
  assert.equal(byName("maintenance_banner").isFor(Global), true);
});

test("rich values by name are decoded into the flag's type", async () => {
  const application = app();
  const button = byName("purchase-button");
  await application.scope(async () => new Member(1).features().activateWith(button, "tart-orange"));
  assert.equal(await application.scope(async () => new Member(1).features().value(button)), "tart-orange");
  assert.equal(
    await application.scope(async () => new Member(1).features().value(purchaseButton)),
    ButtonColor.TartOrange,
  );
  assert.equal(
    await application.scope(async () => new Member(7).features().value(button)),
    false,
    "inactive is `false`",
  );
});

test("a value that doesn't fit is a 422 and stores nothing", async () => {
  const application = app();
  const button = byName("purchase-button");
  await application.scope(async () =>
    new Member(1).features().activateWith(purchaseButton, ButtonColor.BlueSapphire),
  );
  for (const given of ["magenta", false, { color: "blue-sapphire" }]) {
    await assert.rejects(
      () => application.scope(async () => new Member(1).features().activateWith(button, given)),
      (error: unknown) => {
        assert.ok(error instanceof HttpError);
        assert.equal(error.status, 422, `${JSON.stringify(given)}: ${error}`);
        assert.match(error.message, /`purchase-button` flag/);
        return true;
      },
    );
  }
  assert.equal(
    await application.scope(async () => new Member(1).features().value(purchaseButton)),
    ButtonColor.BlueSapphire,
  );
});

test("flags of another scope or kind are server errors", async () => {
  const application = app();
  const errors = await application.scope(async () => {
    const features = new Member(3).features();
    return [
      await features.activate(byName("billing_v2")).then(() => undefined, (error) => error),
      await features.activate(byName("purchase-button")).then(() => undefined, (error) => error),
      await features.activateWith(byName("new_api"), true).then(() => undefined, (error) => error),
      await activate(byName("new_api")).then(() => undefined, (error) => error),
    ];
  });
  const expected = [
    "the `billing_v2` flag is checked for `core::feature::Team`, not `core::feature::Member`",
    "the `purchase-button` flag has a rich value, so it activates with `activate_with`",
    "the `new_api` flag is a `bool`, so it activates with `activate`",
    "the `new_api` flag is checked for `core::feature::Member`, not `laravel::feature::Global`",
  ];
  for (const [error, message] of errors.map((error, index) => [error, expected[index]] as const)) {
    assert.ok(error instanceof HttpError, String(error));
    assert.equal(error.status, 500, error.message);
    assert.equal(error.message, message);
  }
  assert.equal(
    (await application.scope(async () => new Member(3).features().all())).new_api,
    false,
    "nothing was stored",
  );
});

test("everyone and application-wide functions take flags by name", async () => {
  const application = app();
  for (const id of [1, 3]) {
    await application.scope(async () => new Member(id).features().active(newApi));
  }
  await application.scope(async () => everyone().activate(byName("new_api")));
  for (const id of [1, 3]) {
    assert.equal(await application.scope(async () => new Member(id).features().active(newApi)), true);
  }
  const banner = byName("maintenance_banner");
  await application.scope(async () => deactivate(banner));
  assert.equal(await application.scope(async () => active(maintenanceBanner)), false);
  assert.equal(await application.scope(async () => value(banner)), false);
});

test("defined lists flags by stored name", () => {
  const names = defined().map((flag) => flag.name());
  assert.deepEqual([...names].sort(), names, String(names));
  const members = defined().filter((flag) => flag.isFor(Member)).map((flag) => flag.name());
  assert.deepEqual(members, ["holiday_banner", "new_api", "new_checkout", "purchase-button", "ticket"]);
});

test("an admin endpoint changes a flag by name", async () => {
  const application = app();
  const color = () => application.scope(async () => new Member(1).features().value(purchaseButton));

  const first = await request(application, "/api/members/1/flags/purchase-button", {
    method: "PUT",
    json: { value: "tart-orange" },
  });
  assert.equal(first.status, 204);
  assert.equal(await color(), ButtonColor.TartOrange);

  const invalid = await request(application, "/api/members/1/flags/purchase-button", {
    method: "PUT",
    json: { value: "magenta" },
  });
  assert.equal(invalid.status, 422);
  assert.match(await invalid.text(), /The value doesn't fit the `purchase-button` flag/);

  const missing = await request(application, "/api/members/1/flags/retired", {
    method: "PUT",
    json: { value: "tart-orange" },
  });
  assert.equal(missing.status, 404);
  assert.equal(await color(), ButtonColor.TartOrange);

  const cleared = await request(application, "/api/members/1/flags/purchase-button", {
    method: "PUT",
    json: { value: null },
  });
  assert.equal(cleared.status, 204);
  assert.equal(await color(), undefined);
});

class SharedStore extends MemoryStore implements FeatureStore {
  value(feature: string, member: number): string | undefined {
    return this.rows.get(StoredValues.key(feature, ScopeKey.new("members", member)));
  }

  async definedFor(scope: ScopeKey): Promise<string[]> {
    const names: string[] = [];
    for (const key of this.rows.keys()) {
      const split = key.indexOf("\0");
      if (key.slice(split + 1) === scope.asStr()) names.push(key.slice(0, split));
    }
    return names;
  }
}

test("custom store drivers receive the reads and writes", async () => {
  const store = new SharedStore();
  store.rows.set(StoredValues.key("new_api", ScopeKey.new("members", 3)), "true");
  const application = configure()
    .withEnv("FEATURE_STORE", "Shared")
    .withServices((services) => {
      featureDrivers(services).extend("shared", () => store);
    })
    .create();

  assert.equal(await (await request(application, "/api/new-api", { headers: { "x-member": "2" } })).text(), "true");
  assert.equal(await (await request(application, "/api/new-api", { headers: { "x-member": "3" } })).text(), "true");
  assert.equal(await resolutions(application), 1, "member 3's value is read from the store");
  assert.equal(store.value("new_api", 2), "true");

  await application.scope(async () => new Member(2).features().deactivate(newApi));
  assert.equal(store.value("new_api", 2), "false");

  await application.scope(async () => everyone().forget(newApi));
  assert.equal(store.rows.size, 0);
});

test("stores can define flags the code doesn't", async () => {
  const store = new SharedStore();
  store.rows.set(StoredValues.key("new-onboarding", ScopeKey.new("members", 3)), '"v2"');
  store.rows.set(StoredValues.key("dark-mode", ScopeKey.global()), "true");
  const application = configure()
    .withEnv("FEATURE_STORE", "shared")
    .withServices((services) => {
      featureDrivers(services).extend("shared", () => store);
    })
    .create();

  await application.scope(async () => {
    const member = new Member(3);
    assert.equal(find("new-onboarding"), undefined, "the code doesn't define it");
    assert.equal(await new Member(2).features().find("new-onboarding"), undefined);
    const flag = await member.features().find("new-onboarding");
    if (flag === undefined) throw new HttpError(404);
    assert.equal(flag.isExternal(), true);
    assert.equal(await member.features().value(flag), "v2");
    assert.equal((await member.features().all())["new-onboarding"], "v2");
    assert.equal((await all())["dark-mode"], true);
    const named = await member.features().find("new_api");
    assert.equal(named?.isExternal(), false);

    await member.features().activateWith(flag, "v3");
    assert.equal(await member.features().value(flag), "v3");
    await member.features().deactivate(flag);
    assert.equal(await member.features().active(flag), false);
  });
  assert.equal(store.value("new-onboarding", 3), "false");
});

test("unregistered feature stores stop startup", () => {
  assert.throws(
    () => configure().withEnv("FEATURE_STORE", "redis").tryCreate(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        "the application's feature store is invalid: the feature store `redis` isn't registered",
      );
      return true;
    },
  );
});

test("option scopes check user or guest features directly", async () => {
  const application = app();
  const [guestBanner, memberBanner, guestAll, borrowedGuest] = await application.scope(async () => {
    const nobody: Member | undefined = undefined;
    const member: Member | undefined = new Member(2);
    const borrowed: Member | undefined = undefined;
    return [
      await optionalFeatures(nobody, Member).active(holidayBanner),
      await optionalFeatures(member, Member).active(holidayBanner),
      await optionalFeatures(nobody, Member).all(),
      await optionalFeatures(borrowed, Member).active(holidayBanner),
    ] as const;
  });
  assert.equal(guestBanner, true);
  assert.equal(memberBanner, false);
  assert.equal(borrowedGuest, true);
  assert.equal(guestAll.holiday_banner, true);
  assert.equal(guestAll.new_api, false);
});

test("inactive, someAreActive, and allAreActive", async () => {
  const application = app();
  await application.scope(async () => {
    const even = new Member(2);
    const odd = new Member(3);
    assert.equal(await even.features().inactive(newApi), false);
    assert.equal(await odd.features().inactive(newApi), true);
    assert.equal(await even.features().someAreActive([newApi, holidayBanner]), true);
    assert.equal(await odd.features().someAreActive([newApi, holidayBanner]), false);
    assert.equal(await even.features().allAreActive([newApi, newCheckout]), true);
    assert.equal(await odd.features().allAreActive([newApi, newCheckout]), false);
    assert.equal(await someAreActive([maintenanceBanner, announcement]), true);
    assert.equal(await allAreActive([maintenanceBanner, announcement]), false);
    assert.equal(await inactive(announcement), true);
  });
});
