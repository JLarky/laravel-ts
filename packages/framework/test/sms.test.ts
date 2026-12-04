// `laravel-rust-0.1.4/tests/sms.rs` and `sms/message.rs` unit tests.
import assert from "node:assert/strict";
import test from "node:test";
import { fake as clientFake, response as clientResponse } from "../src/client/index.ts";
import { generateKey } from "../src/crypt/index.ts";
import { Application } from "../src/foundation/index.ts";
import type { AppConfig } from "../src/foundation/config.ts";
import { registerQueue } from "../src/queue/index.ts";
import { queueFromEnv } from "../src/queue/config.ts";
import {
  Message,
  PhoneNumber,
  defaultSmsConfig,
  fake,
  telnyxSender,
  to,
  validateSms,
  deliverJob,
} from "../src/sms/index.ts";
import { withTelnyxSms } from "./sms-support.ts";

void deliverJob;

function configure() {
  return Application.configure()
    .forTesting()
    .withEnvs([
      ["SMS_SENDER", "telnyx"],
      ["SMS_FROM", "+15555550100"],
      ["TELNYX_KEY", "KEY_TEST"],
    ])
    .withConfig((config) => withTelnyxSms(config))
    .withServices((services, config) => {
      registerQueue(services, { ...queueFromEnv(), default: "sync" }, config.env === "testing");
    });
}

test("numbers normalize to e164 and reject malformed numbers", () => {
  for (const [number, normalized] of [
    ["+15555550123", "+15555550123"],
    ["+1 (555) 555-0123", "+15555550123"],
    ["+44 20.7946.0958", "+442079460958"],
    ["+6834002", "+6834002"],
  ]) {
    assert.equal(new PhoneNumber(number).normalized().asStr(), normalized, number);
  }
  for (const number of [
    "555-0123",
    "15555550123",
    "+0155555501",
    "+123456",
    "+1234567890123456",
    "+1555555012x",
    "+1555\n5550123",
  ]) {
    assert.throws(() => new PhoneNumber(number).normalized(), /E\.164/);
  }
});

test("telnyx receives the message with its id as the idempotency key", async () => {
  const app = configure().create();
  await app.scope(async () => {
    const http = clientFake().with("api.telnyx.com/v2/messages", clientResponse().json({ data: { id: "40317f8e-msg" } }));
    const sent = await to("+1 (555) 555-0123").send("Your sign-in code is 913642");
    assert.equal(sent.id, "40317f8e-msg");
    const request = http.sent()[0]!;
    assert.equal(request.header("authorization"), "Bearer KEY_TEST");
    assert.equal(request.header("idempotency-key")?.length, 36);
    assert.deepEqual(request.json(), {
      to: "+15555550123",
      from: "+15555550100",
      text: "Your sign-in code is 913642",
    });
    void http;
  });
});

test("telnyx messaging profiles send without a from number", async () => {
  const app = configure()
    .withConfig((config) => ({
      ...config,
      key: generateKey(),
      sms: {
        ...defaultSmsConfig(),
        default: "telnyx",
        from: undefined,
        senders: {
          ...defaultSmsConfig().senders,
          telnyx: telnyxSender("KEY_TEST"),
          pool: telnyxSender("KEY_POOL", { messagingProfileId: "profile-1" }),
        },
      },
    }))
    .withServices((services, config) => {
      registerQueue(services, { ...queueFromEnv(), default: "sync" }, config.env === "testing");
    })
    .create();
  await app.scope(async () => {
    const http = clientFake().with("api.telnyx.com/v2/messages", clientResponse().json({ data: { id: "msg" } }));
    await to("+15555550123").sender("pool").send("Hi");
    const error = await to("+15555550123").send("Hi").then(
      () => assert.fail("expected error"),
      (error: Error) => error,
    );
    assert.deepEqual(http.sent()[0]!.json(), {
      to: "+15555550123",
      text: "Hi",
      messaging_profile_id: "profile-1",
    });
    assert.match(error.message, /SMS_FROM` or `TELNYX_MESSAGING_PROFILE_ID/);
    assert.equal(http.sent().length, 1);
  });
});

test("invalid messages fail before any sender runs", async () => {
  const app = configure().create();
  await app.scope(async () => {
    using smsFake = fake();
    await assert.rejects(async () => {
      await to("555-0123").send("Hi");
    }, /E\.164/);
    await assert.rejects(async () => {
      await to("+15555550123").queue("");
    }, /no text/);
    await assert.rejects(async () => {
      await to("+15555550123").sender("missing").send("Hi");
    }, /isn't defined/);
    await assert.rejects(async () => {
      await to("+15555550123").send(Message.fromText("Hi").from("+1555\r\nBcc"));
    }, /sender ID/);
    smsFake.assertNothingSent();
  });
});

test("the fake records checked messages and where queued ones go", async () => {
  const app = configure()
    .withConfig((config) => withTelnyxSms(config, { queue: "sms" }))
    .withServices((services, config) => {
      registerQueue(
        services,
        {
          ...queueFromEnv(),
          default: "database",
          connections: { ...queueFromEnv().connections, sync: { driver: "sync" } },
        },
        config.env === "testing",
      );
    })
    .create();
  await app.scope(async () => {
    using smsFake = fake();
    await to("+1 555 555 0123").send("Sent now");
    await to("+15555550123")
      .queue(Message.fromText("Queued later").from("ACME"))
      .onConnection("sync")
      .onQueue("priority")
      .delay(5 * 60_000);
    await to("+15555550124").queue("Queued");
    smsFake.assertSentTimes(1).assertQueuedTimes(2);
    smsFake.assertSentWhere(
      (sms) =>
        sms.to().asStr() === "+15555550123" &&
        sms.from() === "+15555550100" &&
        sms.text() === "Sent now",
    );
    const queued = smsFake.queued();
    assert.deepEqual([queued[0]!.from(), queued[0]!.connection(), queued[0]!.queue()], ["ACME", "sync", "priority"]);
    assert.equal(queued[0]!.delayMs(), 5 * 60_000);
    assert.deepEqual([queued[1]!.connection(), queued[1]!.queue()], ["database", "sms"]);
    assert.equal(queued[1]!.delayMs(), 0);
  });
});

test("queued messages are sent by the sync worker", async () => {
  const app = configure()
    .withConfig((config) => withTelnyxSms(config, { queueConnection: "sync" }))
    .withServices((services, config) => {
      registerQueue(services, { ...queueFromEnv(), default: "sync" }, config.env === "testing");
    })
    .create();
  await app.scope(async () => {
    const http = clientFake().with("api.telnyx.com/v2/messages", clientResponse().json({ data: { id: "msg" } }));
    await to("+15555550123").queue("Your order shipped.");
    assert.equal(http.sent()[0]!.json().text, "Your order shipped.");
  });
});

test("the log sender is the default without env overrides", async () => {
  const app = Application.configure()
    .forTesting()
    .withConfig((config) => ({ ...config, key: generateKey() }))
    .withServices((services, config) => {
      registerQueue(services, { ...queueFromEnv(), default: "sync" }, config.env === "testing");
    })
    .create();
  await app.scope(async () => {
    const http = clientFake();
    const sent = await to("+15555550123").send("Hi");
    assert.equal(sent.id, undefined);
    assert.equal(http.sent().length, 0);
  });
});

test("startup rejects an undefined default sender or queue connection", () => {
  assert.throws(
    () =>
      Application.configure()
        .withConfig((config) => ({ ...config, sms: { ...config.sms!, default: "twilio" } }))
        .create(),
    /default SMS sender `twilio`/,
  );
  const config: AppConfig = Application.configure().create().config;
  const bad = validateSms(
    { ...config, sms: { ...config.sms!, queueConnection: "missing" } },
    config.queue,
  );
  assert.match(bad ?? "", /queue connection `missing`/);
});