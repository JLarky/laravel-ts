// `laravel-rust-0.1.4/tests/slack.rs` (without notifications) and module unit tests.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { fake as clientFake, response as clientResponse } from "../src/client/index.ts";
import { generateKey } from "../src/crypt/index.ts";
import { Application } from "../src/foundation/index.ts";
import { registerQueue } from "../src/queue/index.ts";
import { queueFromEnv } from "../src/queue/config.ts";
import {
  Button,
  Message,
  Route,
  Section,
  authorizeUrl,
  checkMessageBlocks,
  date,
  install,
  interactions,
  link,
  markdown,
  mention,
  send,
  slackAction,
  verifySlackSignature,
} from "../src/slack/index.ts";
import type { Interaction } from "../src/slack/interaction.ts";

const SECRET = "8f742231b10e8888abcd99yyyzzz85a5";

class Refund {
  invoice = 0;
}
slackAction<Refund>({
  name: "tests.refund",
  handle: async (self, interaction) => {
    await interaction.update(markdown`Invoice #${self.invoice} refunded by ${mention(interaction.userId())}`);
  },
})(Refund);

function app() {
  return Application.configure()
    .forTesting()
    .withEnvs([
      ["SLACK_BOT_TOKEN", "xoxb-default"],
      ["SLACK_SIGNING_SECRET", SECRET],
    ])
    .withConfig((config) => ({
      ...config,
      key: generateKey(),
      queue: { ...queueFromEnv(), default: "sync" },
      slack: {
        ...config.slack!,
        botToken: "xoxb-default",
        signingSecret: SECRET,
      },
    }))
    .withServices((services, config) => {
      registerQueue(services, { ...queueFromEnv(), default: "sync" }, config.env === "testing");
    })
    .withRouting((routing) => {
      routing.api((route) => {
        route.post("/slack/interactions", async (_params, request) => interactions(request));
      });
    })
    .create();
}

test("plain values are escaped and markdown is not", () => {
  const name = "<!channel> & co";
  assert.equal(markdown`${name}`.asStr(), "&lt;!channel&gt; &amp; co");
  assert.equal(mention("U1>").asStr(), "<@U1%3E>");
  assert.equal(link("https://x.test/a|b>c", "<b>").asStr(), "<https://x.test/a%7Cb%3Ec|&lt;b&gt;>");
});

test("dates fall back to utc", () => {
  const stamp = date(1793376300);
  assert.equal(stamp.asStr(), "<!date^1793376300^{date_short_pretty} at {time}|2026-10-30 16:05 UTC>");
});

test("messages over slack limits fail before any is sent", async () => {
  const application = app();
  await application.scope(async () => {
    const http = clientFake().with("slack.com/*", clientResponse().json({ ok: true }));
    const message = Message.new("Long").header("x".repeat(151));
    assert.throws(() => checkMessageBlocks(message), /151 characters; Slack allows 150/);
    await assert.rejects(() => send(Route.channel("C1"), message), /151 characters/);
    assert.equal(http.sent().length, 0);
  });
});

test("channel routes post block kit messages", async () => {
  const application = app();
  await application.scope(async () => {
    const http = clientFake().with("slack.com/api/chat.postMessage", clientResponse().json({ ok: true }));
    const message = Message.new("<!channel> paid invoice #42")
      .header("Invoice paid")
      .section(
        Section.new(markdown`*<!channel>* paid ${link("https://forge.test/invoices/42", "invoice #42")}`).field(
          "Amount",
          "$1,200 & tax",
        ),
      );
    await send(Route.token(Route.channel("C0123"), "xoxb-team"), message);
    const request = http.sent()[0]!;
    assert.equal(request.url, "https://slack.com/api/chat.postMessage");
    assert.equal(request.header("authorization"), "Bearer xoxb-team");
    assert.equal(request.json().channel, "C0123");
  });
});

test("authorize url asks for bot scopes", async () => {
  const application = Application.configure()
    .forTesting()
    .withEnvs([["SLACK_CLIENT_ID", "123.456"]])
    .withConfig((config) => ({
      ...config,
      slack: { ...config.slack!, clientId: "123.456" },
    }))
    .create();
  await application.scope(() => {
    const built = authorizeUrl("s&t=1", ["chat:write", "incoming-webhook"]);
    const parsed = new URL(built);
    assert.equal(parsed.pathname, "/oauth/v2/authorize");
    assert.equal(parsed.searchParams.get("client_id"), "123.456");
    assert.equal(parsed.searchParams.get("scope"), "chat:write,incoming-webhook");
    assert.equal(parsed.searchParams.get("state"), "s&t=1");
  });
});

test("install trades the code for a bot token", async () => {
  const application = Application.configure()
    .forTesting()
    .withEnvs([
      ["SLACK_CLIENT_ID", "123.456"],
      ["SLACK_CLIENT_SECRET", "client-secret"],
    ])
    .withConfig((config) => ({
      ...config,
      slack: {
        ...config.slack!,
        clientId: "123.456",
        clientSecret: "client-secret",
      },
    }))
    .create();
  await application.scope(async () => {
    const http = clientFake().with(
      "slack.com/api/oauth.v2.access",
      clientResponse().json({
        ok: true,
        access_token: "xoxb-installed",
        scope: "chat:write,incoming-webhook",
        bot_user_id: "U0BOT",
        team: { id: "T0123", name: "Acme" },
        incoming_webhook: {
          channel_id: "C0123",
          channel: "#deploys",
          url: "https://hooks.slack.com/services/T0/B0/X",
        },
      }),
    );
    const installation = await install("code-1");
    assert.equal(installation.botToken, "xoxb-installed");
    assert.equal(installation.teamName, "Acme");
    assert.deepEqual(installation.scopes, ["chat:write", "incoming-webhook"]);
    assert.equal(http.sent()[0]!.url, "https://slack.com/api/oauth.v2.access");
  });
});

function signed(payload: object, ageSeconds: number, secret: string): { body: string; timestamp: string; signature: string } {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const now = Math.floor(Date.now() / 1000);
  const timestamp = String(now - ageSeconds);
  const mac = createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex");
  return { body, timestamp, signature: `v0=${mac}` };
}

test("interactions refuse unsigned requests", async () => {
  const application = app();
  await application.scope(async () => {
    const payload = {
      type: "block_actions",
      user: { id: "U777" },
      container: { channel_id: "C0123", message_ts: "1.2" },
      actions: [{ type: "button", action_id: "link", value: "" }],
    };
    const { body, timestamp, signature } = signed(payload, 0, SECRET);
    const stale = signed(payload, 6 * 60, SECRET);
    assert.throws(
      () => verifySlackSignature(SECRET, new Headers({ "x-slack-signature": "v0=00", "x-slack-request-timestamp": timestamp }), body),
      /signed by Slack/,
    );
    for (const attempt of [
      { body, timestamp, signature: "v0=00" },
      { body: `${body}&x=1`, timestamp, signature },
      stale,
    ]) {
      const response = await application.handle(
        new Request("http://localhost/api/slack/interactions", {
          method: "POST",
          headers: {
            "x-slack-request-timestamp": attempt.timestamp,
            "x-slack-signature": attempt.signature,
          },
          body: attempt.body,
        }),
      );
      assert.equal(response.status, 401);
    }
  });
});

test("buttons run their actions", async () => {
  const application = app();
  await application.scope(async () => {
    const http = clientFake().with(
      "hooks.slack.com/actions/*",
      clientResponse().json({ ok: true }),
    );
    const payload = {
      type: "block_actions",
      user: { id: "U777", team_id: "T1" },
      team: { id: "T1" },
      container: { channel_id: "C0123", message_ts: "1.2" },
      response_url: "https://hooks.slack.com/actions/T1/1/xyz",
      actions: [
        {
          type: "button",
          action_id: "tests.refund#00000000",
          value: JSON.stringify({ invoice: 42 }),
        },
      ],
    };
    // align action_id with encoded name
    const button = Button.action("Refund", "tests.refund", { invoice: 42 });
    const id = (button.toJson() as { action_id: string }).action_id;
    payload.actions[0]!.action_id = id;
    payload.actions[0]!.value = JSON.stringify({ invoice: 42 });
    const { body, timestamp, signature } = signed(payload, 10, SECRET);
    const response = await application.handle(
      new Request("http://localhost/api/slack/interactions", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": signature,
        },
        body,
      }),
    );
    assert.equal(response.status, 200);
    // sync queue runs the job and posts the reply
    assert.ok(http.sent().some((request) => request.url.includes("hooks.slack.com/actions")));
  });
});