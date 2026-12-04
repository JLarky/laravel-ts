/**
 * Port of `laravel-rust-0.1.4/tests/notifications.rs` and the notification cases in `tests/slack.rs`.
 *
 * Skipped: `loaded_relationships_work_directly_as_notifiables` (`tests/notifications.rs`). It sends
 * to a `HasMany`, a `BelongsTo`, and a `BelongsToMany` loaded on sqlite models. laravel-ts has no
 * `HasMany` / `BelongsToMany` notifiable collection. `Authenticated` is not a newtype here, so the
 * provider test passes the user directly (`Notifiables` for `&N`).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fake as httpFake, response as httpResponse } from "../src/client/fake.ts";
import { post } from "../src/client/pending.ts";
import { generateKey } from "../src/crypt/encrypter.ts";
import { Application, type AppConfig } from "../src/foundation/index.ts";
import { resend, mailFromEnv } from "../src/mail/config.ts";
import { fake as mailFake } from "../src/mail/fake.ts";
import { Message, type Mailable } from "../src/mail/message.ts";
import {
  Mail,
  Selected,
  Slack,
  Sms,
  defineChannel,
  fake as notificationFake,
  to,
} from "../src/notification/index.ts";
import { queueFromEnv } from "../src/queue/config.ts";
import { slackFromEnv } from "../src/slack/config.ts";
import { Button, Image, Section, Select, UsersSelect } from "../src/slack/blocks.ts";
import { Route } from "../src/slack/channel.ts";
import { Message as SlackMessage } from "../src/slack/message.ts";
import { link, markdown } from "../src/slack/text.ts";
import { smsFromEnv } from "../src/sms/config.ts";
import { fake as smsFake } from "../src/sms/fake.ts";
import { view } from "../src/view/index.ts";
import { Address } from "../src/mail/address.ts";

const Webhook = defineChannel<string, { text: string }>({
  name: "mail",
  intoMessage(value: unknown) {
    if (typeof value === "string") return { text: value };
    return value as { text: string };
  },
  async send(url, message) {
    await post(url).json(message).ensureSuccessful().send();
  },
});

class User {
  name: string;
  email?: string;
  phone?: string;
  smsAlerts = true;
  webhook?: string;

  constructor(name: string, email?: string, phone?: string) {
    this.name = name;
    this.email = email;
    this.phone = phone;
  }

  withWebhook(webhook: string): this {
    this.webhook = webhook;
    return this;
  }

  mailAddress(): Address | undefined {
    if (this.email === undefined) return undefined;
    return new Address(this.email, this.name);
  }

  smsNumber(): string | undefined {
    return this.phone;
  }

  route(): string | undefined {
    return this.webhook;
  }
}

class InvoicePaidEmail implements Mailable {
  readonly name: string;
  readonly invoiceId: number;

  constructor(name: string, invoiceId: number) {
    this.name = name;
    this.invoiceId = invoiceId;
  }

  build(): Message {
    return Message.new()
      .subject(`Invoice #${this.invoiceId} is paid`)
      .html(view("mail.invoice-paid-email", { name: this.name, invoice_id: this.invoiceId }));
  }
}

class InvoicePaid {
  static channels = [Mail, Sms];
  readonly invoiceId: number;
  readonly amount: number;

  constructor(invoiceId: number, amount: number) {
    this.invoiceId = invoiceId;
    this.amount = amount;
  }

  channels(user: User, selected: Selected): void {
    selected.add(Mail);
    if (user.smsAlerts && this.amount >= 10_000) selected.add(Sms);
  }

  mail(user: User): Mailable {
    return new InvoicePaidEmail(user.name, this.invoiceId);
  }

  sms(user: User): string {
    return `${user.name}, invoice #${this.invoiceId} is paid.`;
  }
}

class Deployed {
  static channels = [Mail, Sms];

  mail(): Mailable {
    return Message.new().subject("Deployed").text("Deployed.");
  }

  sms(): string {
    return "Deployed.";
  }
}

class BrokenFor {
  static channels = [Mail, Sms];
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  mail(user: User): Mailable {
    if (user.name === this.name) return Message.new().html(view("mail.missing", {}));
    return Message.new().subject("Hi").text("Hi");
  }

  sms(): string {
    return "Hi";
  }
}

class ServerDown {
  static channels = [Webhook, Mail];
  readonly host: string;

  constructor(host: string) {
    this.host = host;
  }

  channels(user: User, selected: Selected): void {
    selected.add(Webhook);
    if (user.name === "Taylor") selected.add(Mail);
  }

  message(user: User): string {
    return `${user.name}, ${this.host} is down.`;
  }

  mail(): Mailable {
    return Message.new().subject(`${this.host} is down`).text("Down.");
  }
}

class Pinged {
  static channels = [Webhook];

  message(): string {
    return "Ping";
  }
}

class Team {
  readonly route?: Route;

  constructor(route?: Route) {
    this.route = route;
  }

  static on(route: string): Team {
    return new Team(Route.fromString(route));
  }

  slackRoute(): Route | undefined {
    return this.route;
  }
}

class SlackInvoice {
  static channels = [Slack];
  readonly customer: string;

  constructor(customer: string) {
    this.customer = customer;
  }

  slack(): SlackMessage {
    return new SlackMessage(`${this.customer} paid invoice #42`)
      .header("Invoice paid")
      .section(
        Section.new(markdown`*${this.customer}* paid ${link("https://forge.test/invoices/42", "invoice #42")}`)
          .field("Amount", "$1,200 & tax")
          .accessory(Image.new("https://forge.test/logo.png", "Forge")),
      )
      .divider()
      .actions([
        Button.link("View", "https://forge.test/invoices/42").primary(),
        Button.action("Refund", "tests.refund", { invoice: 42 }).danger().confirm("Refund $1,200?"),
        new Select("Priority", "tests.priority").option("Low", { level: 1 }).option("High", { level: 2 }),
        new UsersSelect("Assign", "tests.assign", { incident: 42 }),
      ])
      .context(["Sent by Forge"])
      .thread("1700000000.000100");
  }
}

class TooLong {
  static channels = [Slack];

  slack(): SlackMessage {
    return new SlackMessage("Long").header("x".repeat(151));
  }
}

function views(): string {
  const root = mkdtempSync(path.join(tmpdir(), "notification-views-"));
  const dir = path.join(root, "resources/views/mail");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "invoice-paid-email.html"), "<p>Thanks, {{ name }}. Invoice #{{ invoice_id }} is paid.</p>");
  return root;
}

function app(root: string, change?: (config: AppConfig) => AppConfig): Application {
  return Application.configure().withConfig((config) => {
    const mail = mailFromEnv({ MAIL_FROM_ADDRESS: "hello@example.com", APP_NAME: "Laravel" });
    mail.default = "resend";
    mail.mailers.resend = resend("re_test");
    mail.queue = "mail";
    const sms = smsFromEnv({ SMS_SENDER: "telnyx", SMS_FROM: "+15555550100", TELNYX_KEY: "KEY_TEST" });
    sms.queue = "sms";
    const next: AppConfig = {
      ...config,
      env: "production",
      key: generateKey(),
      basePath: root,
      mail,
      sms,
      queue: queueFromEnv({}),
      slack: slackFromEnv({ SLACK_BOT_TOKEN: "xoxb-default" }),
    };
    return change ? change(next) : next;
  }).create();
}

async function rejection(run: PromiseLike<void>): Promise<Error | undefined> {
  try {
    await run;
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

test("each notifiable receives the channels its notification picks", async () => {
  const application = app(views());
  await application.scope(async () => {
    const notifications = notificationFake();
    const optedOut = new User("James", "james@laravel.com", "+15555550124");
    optedOut.smsAlerts = false;
    const team = [
      new User("Taylor", "taylor@laravel.com", "+1 (555) 555-0123"),
      optedOut,
      new User("Phone Only", undefined, "+15555550125"),
      new User("Nobody"),
    ];

    await to(team).send(new InvoicePaid(42, 25_000));
    await to(team[0]!).send(new InvoicePaid(43, 10));

    const sent = notifications.sent(InvoicePaid).map((item) => {
      const email = item.mail();
      const sms = item.sms();
      return [
        email ? `${email.to[0]} ${email.html}` : undefined,
        sms ? `${sms.to().asStr()} ${sms.text()}` : undefined,
      ];
    });
    assert.deepEqual(sent, [
      [
        "Taylor <taylor@laravel.com> <p>Thanks, Taylor. Invoice #42 is paid.</p>",
        "+15555550123 Taylor, invoice #42 is paid.",
      ],
      ["James <james@laravel.com> <p>Thanks, James. Invoice #42 is paid.</p>", undefined],
      [undefined, "+15555550125 Phone Only, invoice #42 is paid."],
      ["Taylor <taylor@laravel.com> <p>Thanks, Taylor. Invoice #43 is paid.</p>", undefined],
    ]);
    assert.equal(notifications.sent(InvoicePaid).every((item) => !item.queued()), true);
    notifications
      .assertSentToWhere(InvoicePaid, team[1]!, (item) => item.mail() !== undefined && item.sms() === undefined)
      .assertSentToWhere(InvoicePaid, team[0]!, (item) => item.sms()?.text().includes("#42") === true)
      .assertNotSentTo(InvoicePaid, team[3]!);
    notifications.assertNotSent(Deployed);

    const invoices = notifications.sent(InvoicePaid).map((item) => {
      const email = item.mailable(InvoicePaidEmail);
      return [item.notification().invoiceId, email?.invoiceId];
    });
    assert.deepEqual(invoices, [[42, 42], [42, 42], [42, undefined], [43, 43]]);
    notifications.assertSentToWhere(InvoicePaid, team[0]!, (item) => item.notification().invoiceId === 43 && item.sms() === undefined);
    assert.equal(notifications.sent(InvoicePaid)[0]!.mailable(Message), undefined);
    notifications[Symbol.dispose]();
  });
});

test("sent notifications reach each provider once per channel", async () => {
  const application = app(views());
  await application.scope(async () => {
    const http = httpFake()
      .with("api.resend.com/emails", httpResponse().json({ id: "re_1" }))
      .with("api.telnyx.com/v2/messages", httpResponse().json({ data: { id: "msg_1" } }));
    const user = new User("Taylor", "taylor@laravel.com", "+15555550123");

    await to(user).send(new Deployed());

    assert.deepEqual(http.sent().map((request) => request.url), [
      "https://api.resend.com/emails",
      "https://api.telnyx.com/v2/messages",
    ]);
  });
});

test("queued notifications queue one job for each notifiable and channel", async () => {
  const application = app(views());
  await application.scope(async () => {
    const mail = mailFake();
    const sms = smsFake();
    const taylor = new User("Taylor", "taylor@laravel.com", "+15555550123");
    const james = new User("James", "james@laravel.com");

    await to([taylor, james]).queue(new Deployed());
    await to(taylor).queue(new Deployed()).onConnection("sync").onQueue("notifications").delay(5 * 60 * 1000);

    const emails = mail.queued(Message);
    assert.equal(emails.length, 3);
    assert.equal(emails[0]!.hasTo("taylor@laravel.com") && !emails[0]!.hasTo("james@laravel.com"), true);
    assert.equal(emails[1]!.hasTo("james@laravel.com"), true);
    assert.deepEqual([emails[0]!.connection, emails[0]!.queue], ["database", "mail"]);
    assert.deepEqual([emails[2]!.connection, emails[2]!.queue], ["sync", "notifications"]);
    assert.equal(emails[2]!.delayMs, 5 * 60 * 1000);
    const texts = sms.queued();
    assert.equal(texts.length, 2);
    assert.deepEqual([texts[0]!.to(), texts[0]!.queue()], ["+15555550123", "sms"]);
    assert.deepEqual([texts[1]!.queue(), texts[1]!.delayMs()], ["notifications", 5 * 60 * 1000]);
    mail.assertSentTimes(Message, 0);
    sms.assertSentTimes(0);
  });
});

test("a message that fails to build sends and queues none", async () => {
  const application = app(views());
  await application.scope(async () => {
    const mail = mailFake();
    const sms = smsFake();
    const team = [
      new User("Taylor", "taylor@laravel.com", "+15555550123"),
      new User("James", "james@laravel.com", "+15555550124"),
      new User("Bad Number", undefined, "555-0125"),
    ];

    const sent = await rejection(to(team.slice(0, 2)).send(new BrokenFor("James")));
    const queued = await rejection(to(team.slice(0, 2)).queue(new BrokenFor("James")));
    const invalid = await rejection(to(team).send(new BrokenFor("nobody")));

    assert.match(sent?.message ?? "", /mail\.missing/);
    assert.match(queued?.message ?? "", /mail\.missing/);
    assert.match(invalid?.message ?? "", /must be in E\.164 form/);
    mail.assertNothingSent();
    sms.assertNothingSent();
  });
});

test("the notification fake records queued notifications instead of the mail fake", async () => {
  const application = app(views());
  await application.scope(async () => {
    const mail = mailFake();
    const notifications = notificationFake();
    const user = new User("Taylor", "taylor@laravel.com");

    await to(user).queue(new Deployed());
    await to(user).queue(new InvoicePaid(44, 10));

    notifications.assertSentToWhere(InvoicePaid, user, (item) => item.queued() && item.notification().invoiceId === 44);
    notifications
      .assertSentTimes(Deployed, 1)
      .assertSentWhere(Deployed, (item) => item.queued() && item.mail() !== undefined && item.sms() === undefined);
    mail.assertNothingSent();
    notifications[Symbol.dispose]();

    await to(user).queue(new Deployed());
    mail.assertQueuedTimes(Message, 1);
  });
});

test("the notification fake rejects a queue connection that queueing rejects", async () => {
  const application = app(views());
  await application.scope(async () => {
    const user = new User("Taylor", "taylor@laravel.com");
    const unfaked = await rejection(to(user).queue(new Deployed()).onConnection("missing"));
    const notifications = notificationFake();
    const faked = await rejection(to(user).queue(new Deployed()).onConnection("missing"));

    assert.ok(unfaked, "queueing accepted an unknown connection");
    assert.equal(faked?.message, unfaked.message);
    notifications.assertNothingSent();
    notifications[Symbol.dispose]();
  });
});

test("package channels send to each notifiable route", async () => {
  const application = app(views());
  await application.scope(async () => {
    const http = httpFake()
      .with("hooks.example.com/*", httpResponse())
      .with("api.resend.com/emails", httpResponse().json({ id: "re_1" }));
    const team = [
      new User("Taylor", "taylor@laravel.com").withWebhook("https://hooks.example.com/taylor"),
      new User("James", "james@laravel.com").withWebhook("https://hooks.example.com/james"),
      new User("No Hook", "nohook@laravel.com"),
    ];

    await to(team).send(new ServerDown("forge"));
    await to(team[1]!).queue(new Pinged()).onConnection("sync");

    const sent = http.sent().map((request) => [request.url, request.json()] as const);
    const hook = (url: string, text: string) => [`https://hooks.example.com/${url}`, { text }] as const;
    assert.equal(sent.length, 4, JSON.stringify(sent));
    assert.deepEqual(sent[0], hook("taylor", "Taylor, forge is down."));
    assert.equal(sent[1]?.[0], "https://api.resend.com/emails");
    assert.deepEqual(sent[2], hook("james", "James, forge is down."));
    assert.deepEqual(sent[3], hook("james", "Ping"));
  });
});

test("the notification fake records package channel messages by route", async () => {
  const application = app(views());
  await application.scope(async () => {
    const notifications = notificationFake();
    const taylor = new User("Taylor", "taylor@laravel.com").withWebhook("https://hooks.example.com/taylor");
    const otherHook = new User("Taylor", "taylor@laravel.com").withWebhook("https://hooks.example.com/other");
    const james = new User("James").withWebhook("https://hooks.example.com/james");

    await to([taylor, james]).queue(new ServerDown("forge"));

    notifications
      .assertSentToWhere(ServerDown, taylor, (item) => {
        return item.queued()
          && item.mail() !== undefined
          && JSON.stringify(item.message(Webhook)) === JSON.stringify({ text: "Taylor, forge is down." });
      })
      .assertSentToWhere(ServerDown, james, (item) => item.mail() === undefined)
      .assertNotSentTo(ServerDown, otherHook);
    notifications[Symbol.dispose]();
  });
});

test("notifications post block kit messages with the route's token", async () => {
  const application = app(views());
  await application.scope(async () => {
    const http = httpFake().with("slack.com/api/chat.postMessage", httpResponse().json({ ok: true, channel: "C1", ts: "1.2" }));
    const team = new Team(Route.token(Route.channel("C0123"), "xoxb-team"));

    await to(team).send(new SlackInvoice("<!channel>"));

    const sent = http.sent();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, "https://slack.com/api/chat.postMessage");
    assert.equal(sent[0]!.header("authorization"), "Bearer xoxb-team");
    const body = sent[0]!.json<Record<string, unknown>>();
    const elements = ((body.blocks as Record<string, unknown>[])[3]!.elements as Record<string, unknown>[]);
    const ids = elements.flatMap((element) => {
      const id = element.action_id;
      delete element.action_id;
      return typeof id === "string" ? [id] : [];
    });
    const plain = (text: string) => ({ type: "plain_text", text });
    assert.deepEqual(body, {
      channel: "C0123",
      text: "&lt;!channel&gt; paid invoice #42",
      thread_ts: "1700000000.000100",
      blocks: [
        { type: "header", text: plain("Invoice paid") },
        {
          type: "section",
          text: { type: "mrkdwn", text: "*&lt;!channel&gt;* paid <https://forge.test/invoices/42|invoice #42>" },
          fields: [{ type: "mrkdwn", text: "*Amount*\n$1,200 &amp; tax" }],
          accessory: { type: "image", image_url: "https://forge.test/logo.png", alt_text: "Forge" },
        },
        { type: "divider" },
        {
          type: "actions",
          elements: [
            { type: "button", text: plain("View"), url: "https://forge.test/invoices/42", style: "primary" },
            {
              type: "button",
              text: plain("Refund"),
              value: "{\"invoice\":42}",
              style: "danger",
              confirm: {
                title: plain("Are you sure?"),
                text: plain("Refund $1,200?"),
                confirm: plain("Confirm"),
                deny: plain("Cancel"),
              },
            },
            {
              type: "static_select",
              placeholder: plain("Priority"),
              options: [
                { text: plain("Low"), value: "{\"level\":1}" },
                { text: plain("High"), value: "{\"level\":2}" },
              ],
            },
            { type: "users_select", placeholder: plain("Assign") },
          ],
        },
        { type: "context", elements: [{ type: "mrkdwn", text: "Sent by Forge" }] },
      ],
    });
    assert.equal(ids[0]?.startsWith("tests.refund#"), true, JSON.stringify(ids));
    assert.equal(ids[1]?.startsWith("tests.priority#"), true, JSON.stringify(ids));
    assert.equal(ids[2], "tests.assign#{\"incident\":42}");
  });
});

test("routes without a token use the bot token and webhooks use none", async () => {
  const application = app(views());
  await application.scope(async () => {
    const http = httpFake()
      .with("slack.com/api/chat.postMessage", httpResponse().json({ ok: true, channel: "C1", ts: "1.2" }))
      .with("hooks.slack.com/*", httpResponse().body("ok"));
    const teams = [
      Team.on("#ops"),
      Team.on("https://hooks.slack.com/services/T0/B0/X"),
      new Team(),
    ];

    await to(teams).send(new SlackInvoice("Taylor"));

    const sent = http.sent();
    assert.equal(sent.length, 2);
    assert.equal(sent[0]!.header("authorization"), "Bearer xoxb-default");
    assert.equal(sent[0]!.json<Record<string, unknown>>().channel, "#ops");
    assert.equal(sent[1]!.url, "https://hooks.slack.com/services/T0/B0/X");
    assert.equal(sent[1]!.header("authorization"), undefined);
    assert.equal(sent[1]!.json<Record<string, unknown>>().text, "Taylor paid invoice #42");
  });
});

test("messages over slack's limits fail before any is sent", async () => {
  const application = app(views());
  await application.scope(async () => {
    const http = httpFake().with("slack.com/*", httpResponse().json({ ok: true }));
    const teams = [Team.on("C1"), Team.on("C2")];

    const error = await rejection(to(teams).send(new TooLong()));
    const notifications = notificationFake();
    const faked = await rejection(to(teams).send(new TooLong()));

    assert.match(error?.message ?? "", /block 1 \(header\): text has 151 characters; Slack allows 150/);
    assert.equal(faked?.message, error?.message);
    http.assertNothingSent();
    notifications.assertNothingSent();
    notifications[Symbol.dispose]();
  });
});

test("the notification fake records slack messages", async () => {
  const application = app(views());
  await application.scope(async () => {
    const notifications = notificationFake();
    const ops = Team.on("C1");

    await to(ops).queue(new SlackInvoice("Taylor"));

    notifications
      .assertSentToWhere(SlackInvoice, ops, (item) => item.message(Slack)?.text() === "Taylor paid invoice #42")
      .assertNotSentTo(SlackInvoice, Team.on("C2"));
    notifications[Symbol.dispose]();
  });
});

test("failures never show the webhook url", async () => {
  const application = app(views());
  await application.scope(async () => {
    const team = Team.on("https://hooks.slack.com/services/T0/B0/SECRET");
    for (const canned of [
      httpResponse().status(404).body("no_service"),
      httpResponse().status(500),
    ]) {
      const http = httpFake().with("hooks.slack.com/*", canned);
      const error = await rejection(to(team).send(new SlackInvoice("Taylor")));
      assert.equal(error?.message.includes("SECRET"), false, error?.message);
      http[Symbol.dispose]();
    }
    const http = httpFake().with("hooks.slack.com/*", (await import("../src/client/fake.ts")).failedConnection());
    const error = await rejection(to(team).send(new SlackInvoice("Taylor")));
    assert.equal(String(error).includes("SECRET"), false, String(error));
    http[Symbol.dispose]();
  });
});

test("fake assertion errors never show slack tokens or webhook urls", async () => {
  const application = app(views());
  await application.scope(async () => {
    const notifications = notificationFake();
    await to(Team.on("https://hooks.slack.com/services/T0/B0/SECRET")).send(new SlackInvoice("Taylor"));
    let message = "";
    try {
      notifications.assertNothingSent();
    } catch (error) {
      message = (error as Error).message;
    }
    assert.match(message, /\[redacted\]/);
    assert.equal(message.includes("SECRET"), false, message);
    notifications[Symbol.dispose]();
  });
});
