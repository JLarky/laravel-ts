/**
 * Port of `laravel-rust-0.1.4/tests/mail.rs`.
 *
 * Left out, because laravel-ts does not have the thing the Rust test uses:
 * - `derived_mailables_pass_their_fields_to_the_view_named_after_the_struct` (`#[derive(Mailable)]`)
 * - `derived_mailables_take_their_views_and_subject_from_their_options` (the same derive)
 * - `authenticated_users_are_recipients_through_their_address_conversion` (no `Authenticated` newtype)
 * - `loaded_relationships_work_directly_as_mail_recipients` (`HasMany` / `find_or_fail` are not ported)
 * - `failover_skips_ses_mailers_without_the_ses_feature` (SES is always built; there is no feature flag)
 * - the HTTP multipart route in `uploads_attach_their_detected_content_type_and_client_name`
 *   (the request does not parse multipart into `UploadedFile`). `Attachment.fromUpload` is tested directly.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fake as httpFake, response, sequence } from "../src/client/fake.ts";
import { generateKey } from "../src/crypt/encrypter.ts";
import { db } from "../src/db/connection.ts";
import { configFromEnv } from "../src/db/config.ts";
import { JobProcessed } from "../src/queue/events.ts";
import { consoleSink, listFailed, work } from "../src/queue/commands.ts";
import { queueTables } from "../src/queue/database.ts";
import { fake as storageFake } from "../src/storage/testing.ts";
import { Application, type AppConfig } from "../src/foundation/index.ts";
import { setSubscriber, type LogEvent, type Subscriber } from "../src/foundation/telemetry.ts";
import { UploadedFile } from "../src/http/upload.ts";
import { Address } from "../src/mail/address.ts";
import { Attachment } from "../src/mail/attachment.ts";
import { customMailer, failover, mailFromEnv, resend, ses } from "../src/mail/config.ts";
import { MailDrivers, type MailerDefinition } from "../src/mail/drivers.ts";
import { SentMessage } from "../src/mail/email.ts";
import { MailError } from "../src/mail/error.ts";
import { fake as mailFake } from "../src/mail/fake.ts";
import { Message, type Mailable } from "../src/mail/message.ts";
import { mailer, queue, render, send, sendBackground, to } from "../src/mail/pending.ts";
import { Template, Topic } from "../src/mail/resend.ts";
import { fromHtml } from "../src/mail/text.ts";
import type { Transport } from "../src/mail/transport.ts";
import type { Email } from "../src/mail/email.ts";
import { currentSession } from "../src/session/request.ts";
import { view } from "../src/view/index.ts";
import { send as sendRequest } from "./session-support.ts";

const DATABASE_URL = "mysql://root@127.0.0.1:33062/chirper_ts_r10_mail";

class OrderShipped implements Mailable {
  readonly order_id: number;

  constructor(orderId: number) {
    this.order_id = orderId;
  }

  build(): Message {
    return Message.new()
      .subject(`Order #${this.order_id} has shipped`)
      .html(view("mail.shipped", { order_id: this.order_id }))
      .text(`Order #${this.order_id} has shipped.`);
  }
}

class Welcome implements Mailable {
  build(): Message {
    return Message.new().to("admin@example.com").subject("Welcome").text("Hi");
  }
}

function views(): string {
  const root = mkdtempSync(path.join(tmpdir(), "mail-views-"));
  const dir = path.join(root, "resources/views/mail");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "shipped.html"), "<p>Order #{{ order_id }} is on its way.{% if errors %} Errors: {{ errors }}{% endif %}</p>");
  writeFileSync(path.join(dir, "topic.html"), "<p>{{ topic }}</p>");
  writeFileSync(path.join(dir, "topic-text.html"), "{% extends \"mail.layout-text\" %}{% block body %}{{ topic }}{% endblock %}");
  writeFileSync(path.join(dir, "layout-text.html"), "Acme & Co: {% block body %}{% endblock %}");
  writeFileSync(path.join(dir, "delivered.html"), `{% extends "laravel::mail.message" %}
{% import "laravel::mail.components" as mail %}
{% block content %}
<h1>Your order shipped</h1>
<p>Hi {{ name }}, order #42 is on its way.</p>
{% call mail.panel() %}Arriving Friday{% endcall %}
{{ mail.button("Track your order", url) }}
{% call mail.table() %}<table><tr><th>Item</th><th>Price</th></tr><tr><td>Mug</td><td>$12</td></tr></table>{% endcall %}
{% endblock %}
{% block subcopy %}{% call mail.subcopy() %}Trouble with the button? Paste {{ url }} into your browser.{% endcall %}{% endblock %}`);
  return root;
}

function configure(root: string, change?: (config: AppConfig) => void): Application {
  return Application.configure().withConfig((config) => {
    config.name = "Acme";
    config.key = generateKey();
    config.mail = mailFromEnv({ APP_NAME: "Acme", MAIL_FROM_ADDRESS: "orders@acme.test" });
    config.mail.default = "resend";
    config.mail.mailers.resend = resend("re_test");
    change?.(config);
    return { ...config, basePath: root };
  }).create();
}

function subscriber(events: LogEvent[]): Subscriber {
  return {
    onSpanCreated() {},
    onSpanRecord() {},
    onEvent(event) {
      events.push(event);
    },
    eventEnabled() {
      return true;
    },
    spanEnabled() {
      return true;
    },
  };
}

test("html becomes text the way mail/text.rs does", () => {
  assert.equal(fromHtml("<p>Hello</p><p>There</p>"), "Hello\n\nThere");
  assert.equal(fromHtml("<p>Q&amp;A &lt;b&gt;Ann&lt;/b&gt;</p>"), "Q&A <b>Ann</b>");
  assert.equal(fromHtml("<h1>Title</h1>"), "Title\n=====");
  assert.equal(fromHtml('<p><a href="https://acme.test">Track</a></p>'), "Track: https://acme.test");
});

test("the fake records rendered email with merged recipients and the configured sender", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const mail = mailFake();
    const sent = await to({ email: "taylor@laravel.com", name: "Taylor Otwell" })
      .cc(["ops@acme.test", "support@acme.test"])
      .bcc("audit@acme.test")
      .send(new OrderShipped(42));
    await queue(new Welcome());
    to("ops@acme.test").sendBackground(new OrderShipped(7));

    assert.equal(sent.id(), undefined);
    mail.assertSentTimes(OrderShipped, 2).assertQueuedTimes(Welcome, 1);
    mail.assertSentWhere(OrderShipped, (email) => email.mailable instanceof OrderShipped && email.mailable.order_id === 7 && email.hasTo("ops@acme.test"));
    const shipped = mail.sent(OrderShipped).map((email) => (email.mailable as OrderShipped).order_id);
    assert.deepEqual(shipped, [42, 7]);
    mail.assertSentWhere(OrderShipped, (email) => {
      return email.hasTo("TAYLOR@laravel.com")
        && email.hasCc("support@acme.test")
        && email.hasBcc("audit@acme.test")
        && email.subject() === "Order #42 has shipped"
        && email.html() === "<p>Order #42 is on its way.</p>"
        && email.text() === "Order #42 has shipped.";
    });
    const email = mail.sent(OrderShipped)[0]!;
    assert.equal(email.from().email, "orders@acme.test");
    assert.equal(email.from().name, "Acme");
    assert.equal(email.to()[0]?.toString(), "Taylor Otwell <taylor@laravel.com>");
    assert.equal(email.id().length, 36);
    assert.equal(mail.sent(Welcome).length, 0);
    assert.equal(mail.queued(Welcome)[0]?.hasTo("admin@example.com"), true);
    mail.assertNotSent(Message);
  });
});

test("the fake records where queued email goes", async () => {
  const app = configure(views(), (config) => {
    config.mail!.queue = "mail";
  });
  await app.scope(async () => {
    const mail = mailFake();
    await queue(new Welcome());
    await queue(new Welcome()).onConnection("sync").onQueue("priority").delay(600_000);
    const queued = mail.queued(Welcome);
    assert.deepEqual([queued[0]?.connection, queued[0]?.queue, queued[0]?.delayMs], ["database", "mail", 0]);
    assert.deepEqual([queued[1]?.connection, queued[1]?.queue, queued[1]?.delayMs], ["sync", "priority", 600_000]);
    mail.assertQueuedWhere(Welcome, (email) => email.hasTo("admin@example.com") && email.queue === "priority" && email.delayMs === 600_000);
  });
});

test("recipient assertions match international domains in either form", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const mail = mailFake();
    await to("user@bücher.de").send(Message.new().text("Hi"));
    mail.assertSentWhere(Message, (email) => email.hasTo("user@bücher.de") && email.hasTo("USER@xn--bcher-kva.de"));
  });
});

test("text bodies render their views without escaping html", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const topic = `Q&A: <script> isn't "code"`;
    const message = () => Message.new().html(view("mail.topic", { topic })).text(view("mail.topic-text", { topic }));
    for (let i = 0; i < 2; i++) {
      const email = render(message());
      assert.equal(email.text, `Acme & Co: Q&A: <script> isn't "code"`);
      assert.equal(email.html, "<p>Q&amp;A: &lt;script&gt; isn&#039;t &quot;code&quot;</p>");
    }
  });
});

test("mail views rendered during a web request never read its session", async () => {
  const root = views();
  mkdirSync(path.join(root, "resources/views/mail"), { recursive: true });
  writeFileSync(path.join(root, "resources/views/mail/token.html"), "<p>{{ csrf_token() }}</p>");
  writeFileSync(path.join(root, "resources/views/mail/old.html"), `<p>{{ old("email", "none") }}</p>`);
  const app = Application.configure()
    .withConfig((config) => {
      config.name = "Acme";
      config.key = generateKey();
      config.mail = mailFromEnv({ APP_NAME: "Acme", MAIL_FROM_ADDRESS: "orders@acme.test" });
      return { ...config, basePath: root };
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/send", () => {
          const session = currentSession();
          session.flash("_old_input", { email: "taylor@laravel.com" });
          let token: string;
          try {
            token = render(Message.new().html(view("mail.token"))).html ?? "";
          } catch (error) {
            token = error instanceof Error ? error.message : String(error);
          }
          const old = render(Message.new().html(view("mail.old"))).html ?? "";
          return new Response(`${session.token()}\n${token}\n${old}`);
        });
      });
    })
    .create();
  const body = await (await sendRequest(app, "/send")).text();
  const [sessionToken, token, old] = body.split("\n");
  assert.equal(token?.includes(sessionToken ?? "missing"), false);
  assert.match(token ?? "", /`csrf_token\(\)` needs a session/);
  assert.equal(old, "<p>none</p>");
});

test("views render the html body and generate the text body", async () => {
  const app = configure(views(), (config) => {
    config.mail!.logo = "https://acme.test/logo.png";
    config.url = "https://acme.test";
  });
  await app.scope(async () => {
    const delivered = () => view("mail.delivered", {
      name: "Q&A <b>Ann</b>",
      url: "https://acme.test/track?a=1&b=2",
    });
    const email = render(Message.new().view(delivered()));
    assert.equal(
      email.text,
      "Acme: https://acme.test\n\nYour order shipped\n==================\n\nHi Q&A <b>Ann</b>, order #42 is on its way.\n\n    Arriving Friday\n\nTrack your order: https://acme.test/track?a=1&b=2\n\nItem | Price\nMug | $12\n\nTrouble with the button? Paste https://acme.test/track?a=1&b=2 into your browser.\n\n© Acme. All rights reserved.",
    );
    const html = email.html ?? "";
    assert.equal(html.startsWith("<!DOCTYPE html>"), true);
    assert.match(html, /<img src="https:\/\/acme\.test\/logo\.png" alt="Acme"/);
    assert.match(html, /<a href="https:\/\/acme\.test\/track\?a=1&amp;b=2" class="button button-primary"/);
    assert.match(html, /class="panel-content"/);
    assert.match(html, />Arriving Friday<\/td>/);
    assert.match(html, /Hi Q&amp;A &lt;b&gt;Ann&lt;\/b&gt;/);
    for (const message of [Message.new().text("Mine").view(delivered()), Message.new().view(delivered()).text("Mine")]) {
      assert.equal(render(message).text, "Mine");
    }
  });
});

test("applications override mail components in their vendor views", async () => {
  const root = views();
  const vendor = path.join(root, "resources/views/vendor/laravel/mail");
  mkdirSync(vendor, { recursive: true });
  writeFileSync(
    path.join(vendor, "components.html"),
    `{% macro button(label, url) %}{% if mail_text %}<p>{{ label }} at {{ url }}</p>{% else %}<a class="mine" href="{{ url }}">{{ label }}</a>{% endif %}{% endmacro %}`,
  );
  writeFileSync(
    path.join(root, "resources/views/mail/button.html"),
    `{% import "laravel::mail.components" as mail %}{{ mail.button("Go", "https://acme.test") }}`,
  );
  const app = configure(root);
  await app.scope(async () => {
    const email = render(Message.new().view(view("mail.button")));
    assert.equal(email.html, `<a class="mine" href="https://acme.test">Go</a>`);
    assert.equal(email.text, "Go at https://acme.test");
  });
});

test("invalid messages fail before any transport runs", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const http = httpFake().preventStrayRequests();
    const sendTo = (message: Message) => to("taylor@laravel.com").send(message);
    const failures: [Promise<unknown>, string][] = [
      [to("not an address").send(Message.new().text("Hi")), "the recipient address `not an address` isn't a valid email address"],
      [sendTo(Message.new().subject("Hi\r\nBcc: victim@example.com")), "the subject `Hi\\r\\nBcc: victim@example.com` can't contain line breaks"],
      [sendTo(Message.new().header("From", "attacker@example.com")), "the `From` header comes from the message's own fields"],
      [sendTo(Message.new().header("X-Note", "a\nb")), "the `X-Note` header `a\\nb` can't contain line breaks"],
      [sendTo(Message.new().tag("category", "order shipped")), "the `category` tag's value `order shipped` must be 1 to 256 ASCII letters"],
      [sendTo(Message.new().embed("logo", Attachment.fromBytes("a", "a.png")).embed("logo", Attachment.fromBytes("b", "b.png"))), "the content ID `logo` is used by more than one inline image"],
      [sendTo(Message.new().attach(Attachment.fromBytes("", "a\r\nb.pdf"))), "an attachment's file name `a\\r\\nb.pdf` can't contain line breaks"],
      [sendTo(Message.new().attach(Attachment.fromBytes("", "a.pdf").contentType("text/plain\r\nX: y"))), "an attachment's content type `text/plain\\r\\nX: y` can't contain line breaks"],
      [sendTo(Message.new().attach(Attachment.fromUrl("http://cdn.acme.test/a.pdf"))), "must use HTTPS"],
      [send(Message.new().text("Hi")), "the email has no recipients"],
      [mailer("missing").to("taylor@laravel.com").send(Message.new()), "mailer `missing` isn't defined"],
    ];
    for (const [result, message] of failures) {
      const error = await result.then(() => "no error", (caught: unknown) => caught instanceof Error ? caught.message : String(caught));
      assert.equal(error.includes(message), true, `${error} doesn't contain ${message}`);
    }
    http.assertSentCount(0);
    const email = render(Message.new().subject("Preview"));
    assert.deepEqual([email.subject, email.to.length], ["Preview", 0]);
  });
});

test("resend receives every field with the email id as its idempotency key", async () => {
  const root = views();
  mkdirSync(path.join(root, "resources"), { recursive: true });
  writeFileSync(path.join(root, "resources/logo.png"), "logo bytes");
  const app = configure(root);
  await app.scope(async () => {
    const disk = await storageFake("local");
    await disk.put("invoices/42.pdf", "pdf bytes");
    const http = httpFake().with("api.resend.com/emails", response().json({ id: "re_email_1" }));
    const sent = await to(["taylor@laravel.com", "Taylor Otwell"]).bcc("audit@acme.test").send(
      Message.new()
        .from(["billing@acme.test", "Acme Billing"])
        .replyTo(["help@acme.test", "billing@acme.test"])
        .subject("Your invoice")
        .html(`<img src="cid:logo"> Thanks!`)
        .text("Thanks!")
        .header("List-Unsubscribe", "<https://acme.test/unsubscribe>")
        .tag("category", "invoice")
        .attach(Attachment.fromStorageDisk("local", "invoices/42.pdf").name("Invoice.pdf"))
        .attach(Attachment.fromUrl("https://cdn.acme.test/terms.pdf"))
        .embed("logo", Attachment.fromPath("resources/logo.png")),
    );
    assert.equal(sent.id(), "re_email_1");
    const request = http.sent()[0]!;
    assert.equal(request.header("authorization"), "Bearer re_test");
    const key = request.header("idempotency-key") ?? "";
    assert.equal(key.length, 36);
    assert.deepEqual(request.json(), {
      from: "Acme Billing <billing@acme.test>",
      to: ["Taylor Otwell <taylor@laravel.com>"],
      bcc: ["audit@acme.test"],
      reply_to: ["help@acme.test", "billing@acme.test"],
      subject: "Your invoice",
      html: `<img src="cid:logo"> Thanks!`,
      text: "Thanks!",
      headers: { "List-Unsubscribe": "<https://acme.test/unsubscribe>" },
      tags: [{ name: "category", value: "invoice" }],
      attachments: [
        { filename: "Invoice.pdf", content_type: "application/pdf", content: Buffer.from("pdf bytes").toString("base64") },
        { filename: "terms.pdf", content_type: "application/pdf", path: "https://cdn.acme.test/terms.pdf" },
        { filename: "logo.png", content_type: "image/png", content: Buffer.from("logo bytes").toString("base64"), content_id: "logo" },
      ],
    });
  });
});

test("resend templates and topics are typed options other transports ignore", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const http = httpFake().with("api.resend.com/emails", response().json({ id: "re_email_2" }));
    const template = () => Message.new().subject("Welcome").with(Template.new("welcome").variable("CTA_LINK", "https://acme.test").variable("SEATS", 3)).with(Topic.new("onboarding"));
    await to("taylor@laravel.com").send(template());
    await mailer("log").to("taylor@laravel.com").send(template());
    const error = await to("taylor@laravel.com").send(template().html("<p>Hi</p>")).then(() => "", (caught: unknown) => caught instanceof Error ? caught.message : String(caught));
    assert.match(error, /a Resend template supplies the email's body/);
    http.assertSentCount(1);
    const body = http.sent()[0]!.json<Record<string, unknown>>();
    assert.deepEqual(body.template, { id: "welcome", variables: { CTA_LINK: "https://acme.test", SEATS: 3 } });
    assert.equal(body.topic_id, "onboarding");
    assert.equal(body.html, undefined);
  });
});

test("resend rejections report the provider's message", async () => {
  const app = configure(views());
  await app.scope(async () => {
    httpFake().with("api.resend.com/emails", response().status(422).json({ statusCode: 422, name: "validation_error", message: "Invalid `from` field." }));
    const error = await to("taylor@laravel.com").send(Message.new().text("Hi")).then(() => {
      throw new Error("expected a rejection");
    }, (caught: unknown) => caught);
    assert.ok(error instanceof MailError);
    assert.equal(error.status, 500);
    assert.match(error.message, /Resend rejected the email with HTTP 422: Invalid `from` field\./);
    assert.equal(error.permanent, true);
  });
});

test("a missing resend key fails the send not the startup", async () => {
  const app = configure(views(), (config) => {
    config.mail!.mailers.resend = resend("");
    config.mail!.default = "resend";
  });
  await app.scope(async () => {
    const http = httpFake();
    const error = await to("taylor@laravel.com").send(Message.new().text("Hi")).then(() => "", (caught: unknown) => caught instanceof Error ? caught.message : String(caught));
    assert.match(error, /set `RESEND_API_KEY`/);
    http.assertSentCount(0);
  });
});

test("queued email is rendered by the sender and delivered by the worker", async () => {
  const app = configure(views(), (config) => {
    config.mail!.queueConnection = "sync";
  });
  await app.scope(async () => {
    const http = httpFake().with("api.resend.com/emails", response().json({ id: "re_queued" }));
    await to("taylor@laravel.com").queue(new OrderShipped(7));
    await to("taylor@laravel.com").queue(Message.new().text("Attached").attach(Attachment.fromBytes(new Uint8Array([0, 159, 146, 150]), "data.bin")));
    const first = http.sent()[0]!.json<Record<string, unknown>>();
    assert.equal(first.subject, "Order #7 has shipped");
    assert.equal(first.html, "<p>Order #7 is on its way.</p>");
    const second = http.sent()[1]!.json<{ attachments: { filename: string; content: string }[] }>();
    assert.equal(second.attachments[0]?.filename, "data.bin");
    assert.equal(second.attachments[0]?.content, Buffer.from([0, 159, 146, 150]).toString("base64"));
  });
});

test("background email is sent after the caller returns", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const http = httpFake().with("api.resend.com/emails", response().json({ id: "re_background" }));
    to("taylor@laravel.com").sendBackground(new OrderShipped(9));
    assert.throws(() => to("taylor@laravel.com").sendBackground(Message.new().subject("a\nb")), /line breaks/);
    const started = Date.now();
    while (http.sent().length === 0) {
      if (Date.now() - started > 2000) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(http.sent()[0]?.json<Record<string, string>>().subject, "Order #9 has shipped");
    const mail = mailFake();
    sendBackground(new Welcome());
    mail.assertSent(Welcome);
  });
});

test("failover mailers try each mailer in order", async () => {
  const app = configure(views(), (config) => {
    config.mail!.mailers.backup = resend("re_backup", "https://backup.acme.test");
    config.mail!.mailers.resilient = failover(["resend", "backup"]);
    config.mail!.default = "resilient";
  });
  await app.scope(async () => {
    const http = httpFake().with("api.resend.com/*", 503).with("backup.acme.test/*", response().json({ id: "re_backup_1" }));
    const sent = await to("taylor@laravel.com").send(Message.new().text("Hi"));
    assert.equal(sent.id(), "re_backup_1");
    const keys = http.sent().map((request) => request.header("idempotency-key"));
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1]);
  });
});

test("custom drivers create transports lazily with each mailer's settings", async () => {
  let created = 0;
  const sent: string[] = [];
  const root = views();
  const app = Application.configure()
    .withConfig((config) => {
      config.name = "Acme";
      config.key = generateKey();
      config.mail = mailFromEnv({ APP_NAME: "Acme", MAIL_FROM_ADDRESS: "orders@acme.test" });
      config.mail.mailers.primary = customMailer("Inbox", { inbox: "primary" });
      config.mail.mailers.secondary = customMailer("inbox", { inbox: "secondary" });
      config.mail.default = "primary";
      return { ...config, basePath: root };
    })
    .withServices((services) => {
      services.built(MailDrivers)!.extend("inbox", async (_services, definition: MailerDefinition) => {
        created += 1;
        const inbox = definition.settings<{ inbox: string }>().inbox;
        const transport: Transport = {
          async send(email: Email) {
            const first = email.attachments[0];
            const attachment = first === undefined ? "" : new TextDecoder().decode(await first.bytes());
            sent.push(`${inbox}:${attachment}`);
            return new SentMessage(`${inbox}-1`);
          },
        };
        return transport;
      });
    })
    .create();
  assert.equal(created, 0);
  await app.scope(async () => {
    const disk = await storageFake("local");
    await disk.put("notes.txt", "from storage");
    for (let i = 0; i < 2; i++) {
      await to("taylor@laravel.com").send(Message.new().attach(Attachment.fromStorage("notes.txt")));
    }
    const sentMessage = await mailer("secondary").to("taylor@laravel.com").send(Message.new().text("Hi"));
    assert.equal(sentMessage.id(), "secondary-1");
  });
  assert.equal(created, 2);
  assert.deepEqual(sent, ["primary:from storage", "primary:from storage", "secondary:"]);
});

test("startup rejects invalid mailers", () => {
  const cases: [(config: AppConfig) => void, string][] = [
    [(config) => {
      config.mail = mailFromEnv();
      config.mail.default = "missing";
    }, "default mailer `missing` isn't defined"],
    [(config) => {
      config.mail = mailFromEnv();
      config.mail.mailers.postmark = customMailer("postmark");
    }, "mailer `postmark` uses driver `postmark`, which isn't registered"],
    [(config) => {
      config.mail = mailFromEnv();
      config.mail.mailers.a = failover(["b"]);
      config.mail.mailers.b = failover(["a"]);
    }, "fails over to itself"],
    [(config) => {
      config.mail = mailFromEnv();
      config.mail.queueConnection = "missing";
    }, "mail queue connection `missing` isn't configured"],
  ];
  for (const [change, message] of cases) {
    assert.throws(() => Application.configure().withConfig((config) => {
      change(config);
      return config;
    }).create(), new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("uploads attach their detected content type and client name", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const file = await UploadedFile.fromFile(new File([png], "screen.jpg", { type: "text/plain" }));
  const app = configure(views());
  await app.scope(async () => {
    const attachment = await Attachment.fromUpload(file);
    assert.equal(attachment.fileName(), "screen.jpg");
    assert.equal(attachment.mimeType(), "image/png");
    assert.deepEqual(await attachment.bytes(), png);
  });
});

test("mime messages relate inline images and leave out bcc", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const email = render(
      Message.new()
        .to("taylor@laravel.com")
        .bcc("audit@acme.test")
        .subject("Résumé attached")
        .text("Plain")
        .html(`<img src="cid:logo">`)
        .embed("logo", Attachment.fromBytes("logo bytes", "logo.png"))
        .attach(Attachment.fromBytes("a,b", "data.csv"))
        .header("List-Unsubscribe", "<https://acme.test/u>"),
    );
    const mime = new TextDecoder().decode(await email.toMime());
    assert.match(mime, new RegExp(`Message-ID: <${email.id}@acme.test>`));
    assert.match(mime, /From: "Acme" <orders@acme\.test>/);
    assert.match(mime, /To: <taylor@laravel.com>/);
    assert.equal(mime.includes("audit@acme.test"), false);
    assert.match(mime, /Subject: =\?utf-8\?/);
    assert.match(mime, /List-Unsubscribe: <https:\/\/acme\.test\/u>/);
    const mixed = mime.indexOf("multipart/mixed");
    const alternative = mime.indexOf("multipart/alternative");
    const related = mime.indexOf("multipart/related");
    const contentId = mime.indexOf("Content-ID: <logo>");
    const csv = mime.indexOf('filename="data.csv"');
    assert.ok(mixed < alternative && alternative < related && related < contentId && contentId < csv, mime);
  });
});

test("mime headers encode non-ASCII names and escape attachment file names", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const email = render(
      Message.new()
        .to(new Address("jurgen@acme.test").withName("Jürgen Müller"))
        .subject("Hi")
        .text("Plain")
        .attach(Attachment.fromBytes("a", 'x"; filename="forged.txt'))
        .attach(Attachment.fromBytes("b", "résumé.pdf")),
    );
    const mime = new TextDecoder().decode(await email.toMime());
    assert.match(mime, /To: =\?utf-8\?B\?[A-Za-z0-9+/=]+\?= <jurgen@acme\.test>/);
    assert.equal(mime.includes("Müller"), false);
    assert.match(mime, /filename="x\\"; filename=\\"forged\.txt"/);
    assert.equal(/; filename="forged\.txt"/.test(mime), false);
    assert.match(mime, /filename\*=utf-8''r%C3%A9sum%C3%A9\.pdf/);
  });
});

test("attachments over 25 MiB fail the send", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const disk = await storageFake("local");
    await disk.put("big.bin", new Uint8Array(20 * 1024 * 1024));
    const http = httpFake();
    const error = await to("taylor@laravel.com").send(
      Message.new().attach(Attachment.fromBytes(new Uint8Array(10 * 1024 * 1024), "a.bin")).attach(Attachment.fromStorage("big.bin")),
    ).then(() => "", (caught: unknown) => caught instanceof Error ? caught.message : String(caught));
    assert.match(error, /over 25 MiB/);
    http.assertSentCount(0);
  });
});

test("the fake fails sends and queues whose attachment files are missing", async () => {
  const root = views();
  mkdirSync(path.join(root, "resources"), { recursive: true });
  writeFileSync(path.join(root, "resources/terms.pdf"), "terms");
  const app = configure(root);
  await app.scope(async () => {
    const disk = await storageFake("local");
    await disk.put("invoices/42.pdf", "invoice");
    const mail = mailFake();
    const message = (attachment: Attachment) => Message.new().text("Hi").attach(attachment);
    for (const [attachment, missing] of [
      [Attachment.fromPath("resources/does-not-exist.pdf"), "does-not-exist.pdf"],
      [Attachment.fromStorage("invoices/43.pdf"), "invoices/43.pdf"],
    ] as const) {
      const sent = await to("taylor@laravel.com").send(message(attachment)).then(() => "", (caught: unknown) => caught instanceof Error ? caught.message : String(caught));
      const queued = await to("taylor@laravel.com").queue(message(attachment)).then(() => "", (caught: unknown) => caught instanceof Error ? caught.message : String(caught));
      assert.match(sent, new RegExp(missing.replace(".", "\\.")));
      assert.equal(sent, queued);
    }
    mail.assertNothingSent();
    await to("taylor@laravel.com").send(message(Attachment.fromPath("resources/terms.pdf")));
    await to("taylor@laravel.com").queue(message(Attachment.fromStorage("invoices/42.pdf")));
    mail.assertSentTimes(Message, 1);
    mail.assertQueuedTimes(Message, 1);
  });
});

test("downloaded url attachments count toward the 25 MiB total", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const ten = new Uint8Array(10 * 1024 * 1024);
    httpFake().with("cdn.acme.test/*", response().body(ten));
    const email = (urls: string[]) => {
      let message = Message.new().to("taylor@laravel.com").text("Hi").attach(Attachment.fromBytes(ten, "a.bin"));
      for (const url of urls) message = message.attach(Attachment.fromUrl(url));
      return render(message);
    };
    await email(["https://cdn.acme.test/b.bin"]).toMime();
    const error = await email(["https://cdn.acme.test/b.bin", "https://cdn.acme.test/c.bin"]).toMime().then(() => "", (caught: unknown) => caught);
    assert.ok(error instanceof MailError);
    assert.equal(error.status, 413);
    assert.match(error.message, /over 25 MiB/);
  });
});

test("url attachment errors never show the url's credentials or query", async () => {
  const app = configure(views());
  await app.scope(async () => {
    httpFake().with("cdn.acme.test/*", response().body(new Uint8Array(26 * 1024 * 1024)));
    const message = (url: string) => Message.new().to("taylor@laravel.com").text("Hi").attach(Attachment.fromUrl(url));
    let insecure = "";
    try {
      render(message("https://user:hunter2@cdn.acme.test/a.pdf"));
    } catch (error) {
      insecure = error instanceof Error ? error.message : String(error);
    }
    const oversized = await render(message("https://cdn.acme.test/big.bin?X-Amz-Signature=s3cr3t")).toMime().then(() => "", (caught: unknown) => caught instanceof Error ? caught.message : String(caught));
    assert.match(insecure, /`a\.pdf`/);
    assert.equal(insecure.includes("hunter2"), false);
    assert.match(oversized, /`big\.bin`/);
    assert.equal(oversized.includes("s3cr3t"), false);
  });
});

test("oversized in-memory attachments fail the caller of queue and send background", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const message = () => Message.new().text("Hi").attach(Attachment.fromBytes(new Uint8Array(26 * 1024 * 1024), "big.bin"));
    const queued = await to("taylor@laravel.com").queue(message()).then(() => undefined, (caught: unknown) => caught);
    let background: unknown;
    try {
      to("taylor@laravel.com").sendBackground(message());
    } catch (error) {
      background = error;
    }
    assert.ok(queued instanceof MailError && background instanceof MailError);
    assert.equal(queued.status, 413);
    assert.equal(background.status, 413);
    assert.match(queued.message, /over 25 MiB/);
  });
});

test("text-only mime messages keep inline images as attachments", async () => {
  const app = configure(views());
  await app.scope(async () => {
    const email = render(Message.new().to("taylor@laravel.com").text("Plain").embed("logo", Attachment.fromBytes("logo bytes", "logo.png")));
    const mime = new TextDecoder().decode(await email.toMime());
    assert.match(mime, /multipart\/mixed/);
    assert.match(mime, /filename="logo\.png"/);
    assert.equal(mime.includes("multipart/related"), false);
  });
});

test("ses sends raw mime with every recipient in the envelope", async () => {
  const received: { path: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ path: req.url ?? "", body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ MessageId: "ses-message-1" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    const app = configure(views(), (config) => {
      config.mail!.mailers.ses = ses({
        region: "us-east-1",
        endpoint: `http://127.0.0.1:${port}`,
        credentials: { key: "AKIDEXAMPLE", secret: "secret" },
        configurationSet: "transactional",
      });
      config.mail!.default = "ses";
    });
    const sent = await app.scope(() => to("taylor@laravel.com").cc("ops@acme.test").bcc("audit@acme.test").send(
      Message.new().from(["orders@acme.test", "Café Zoë"]).to("user@bücher.de").subject("Hi").text("Hello").tag("category", "welcome"),
    ));
    assert.equal(sent.id(), "ses-message-1");
    const body = received[0]?.body ?? {};
    assert.equal(received[0]?.path, "/v2/email/outbound-emails");
    assert.equal(body.FromEmailAddress, "orders@acme.test");
    assert.deepEqual(body.Destination, {
      ToAddresses: ["user@xn--bcher-kva.de", "taylor@laravel.com"],
      CcAddresses: ["ops@acme.test"],
      BccAddresses: ["audit@acme.test"],
    });
    assert.deepEqual(body.EmailTags, [{ Name: "category", Value: "welcome" }]);
    assert.equal(body.ConfigurationSetName, "transactional");
    const raw = Buffer.from((body.Content as { Raw: { Data: string } }).Raw.Data, "base64").toString("utf8");
    assert.match(raw, /Subject: Hi/);
    assert.match(raw, /Hello/);
    assert.equal(raw.includes("audit@acme.test"), false);
    assert.match(raw, /xn--bcher-kva\.de/);
    assert.equal(raw.includes("bücher"), false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("mailables, messages, and rendered emails preview as http responses", async () => {
  const root = views();
  const app = Application.configure()
    .withConfig((config) => {
      config.name = "Acme";
      config.key = generateKey();
      config.mail = mailFromEnv({ APP_NAME: "Acme", MAIL_FROM_ADDRESS: "orders@acme.test" });
      return { ...config, basePath: root };
    })
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/preview/html", () => Message.new().subject("Release").html("<p>Release</p>").toResponse());
        route.get("/preview/text", () => Message.new().text(view("mail.topic-text", { topic: "API" })).toResponse());
        route.get("/preview/message", () => Message.new().subject("Preview").html("<h1>Hello</h1>").toResponse());
        route.get("/preview/manual", () => render(new Welcome()).toResponse());
      });
    })
    .create();
  const html = await sendRequest(app, "/preview/html");
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type") ?? "", /text\/html/);
  assert.match(await html.text(), /Release/);
  const text = await sendRequest(app, "/preview/text");
  assert.equal(text.status, 200);
  assert.match(text.headers.get("content-type") ?? "", /text\/plain/);
  assert.match(await text.text(), /Acme & Co: API/);
  assert.match(await (await sendRequest(app, "/preview/message")).text(), /<h1>Hello<\/h1>/);
  assert.match(await (await sendRequest(app, "/preview/manual")).text(), /Hi/);
});

test("the log mailer logs the text body at info and the html body at debug", async () => {
  const events: LogEvent[] = [];
  setSubscriber(subscriber(events));
  try {
    const app = Application.configure().withConfig((config) => {
      config.mail = mailFromEnv();
      config.mail.default = "log";
      return config;
    }).create();
    await app.scope(() => to("taylor@laravel.com").send(
      Message.new().subject("Reset password").html("<p>Click https://example.test/reset</p>").text("Visit https://example.test/reset to reset your password."),
    ));
  } finally {
    setSubscriber(undefined);
  }
  const info = events.find((event) => event.message === "Mail logged");
  const html = events.find((event) => event.message === "Mail logged HTML");
  assert.equal(info?.level, "info");
  assert.equal(info?.fields.find(([name]) => name === "text")?.[1], "Visit https://example.test/reset to reset your password.");
  assert.equal(info?.fields.some(([name]) => name === "html"), false);
  assert.equal(html?.level, "debug");
  assert.equal(html?.fields.find(([name]) => name === "html")?.[1], "<p>Click https://example.test/reset</p>");
});

before(async () => {
  const mysql = await import("mysql2/promise");
  const connection = await mysql.createConnection({ host: "127.0.0.1", port: 33062, user: "root" });
  await connection.query("CREATE DATABASE IF NOT EXISTS chirper_ts_r10_mail");
  await connection.end();
  db.configure({ ...configFromEnv({ DATABASE_URL }), maxConnections: 4 });
  await db.execute("drop table if exists job_batch_jobs, job_batches, failed_jobs, jobs");
  await db.transaction(async (tx) => {
    await queueTables().migrate(tx);
  });
});

after(async () => {
  await db.execute("drop table if exists job_batch_jobs, job_batches, failed_jobs, jobs");
  await db.close();
});

test("queued and background email waits for the commit and rollbacks discard it", async () => {
  const app = configure(views(), (config) => {
    config.mail!.queueConnection = "sync";
    config.database = { DATABASE_URL };
  });
  await app.scope(async () => {
    const http = httpFake().with("api.resend.com/*", response().json({ id: "re_committed" }));
    const message = () => Message.new().text("Hi");
    await assert.rejects(db.transaction(async () => {
      await to("taylor@laravel.com").queue(message());
      throw new Error("rollback");
    }));
    await assert.rejects(db.transaction(async () => {
      to("taylor@laravel.com").sendBackground(message());
      throw new Error("rollback");
    }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(http.sent().length, 0);

    await db.transaction(async () => {
      await to("taylor@laravel.com").queue(message());
      assert.equal(http.sent().length, 0);
    });
    assert.equal(http.sent().length, 1);

    const mail = mailFake();
    await assert.rejects(db.transaction(async () => {
      await to("taylor@laravel.com").queue(message());
      throw new Error("rollback");
    }));
    await assert.rejects(db.transaction(async () => {
      to("taylor@laravel.com").sendBackground(message());
      throw new Error("rollback");
    }));
    mail.assertNothingSent();
    await db.transaction(async () => {
      await to("taylor@laravel.com").queue(message());
    });
    await db.transaction(async () => {
      to("taylor@laravel.com").sendBackground(message());
    });
    mail.assertQueuedTimes(Message, 1).assertSentTimes(Message, 1);
  });
});

test("a provider refusal fails for good and a transient error retries", async () => {
  const seen: string[] = [];
  const app = Application.configure()
    .withConfig((config) => {
      config.name = "Acme";
      config.key = generateKey();
      config.mail = mailFromEnv({ APP_NAME: "Acme", MAIL_FROM_ADDRESS: "orders@acme.test", RESEND_API_KEY: "re_test" });
      config.mail.default = "resend";
      config.mail.mailers.resend = resend("re_test");
      config.database = { DATABASE_URL };
      config.queue = {
        default: "database",
        connections: { database: { driver: "database", table: "jobs", queue: "default" }, sync: { driver: "sync" } },
        failed: { driver: "database", table: "failed_jobs" },
        batches: { table: "job_batches", jobsTable: "job_batch_jobs" },
      };
      return { ...config, basePath: views() };
    })
    .withEvents((events) => {
      events.listen(JobProcessed, (event) => {
        seen.push(`attempt ${event.job.attempt} ${event.outcome}`);
      });
    })
    .create();
  await app.scope(async () => {
    httpFake().with("api.resend.com/emails", sequence().push(422).push(503)).preventStrayRequests();
    await to("taylor@laravel.com").queue(Message.new().text("Hi"));
    await to("abigail@laravel.com").queue(Message.new().text("Hi"));
    const sink = consoleSink();
    await work({ stopWhenEmpty: true }, sink);
    const errors = sink.lines.filter((line) => line.startsWith("error"));
    assert.match(errors.join("\n"), /laravel::mail::/);
    assert.equal(errors.join("\n").includes("laravel.mail.deliver.v1"), false);
    const failed = consoleSink(true);
    await listFailed(failed);
    assert.match(failed.lines.join("\n"), /laravel::mail::/);
  });
  assert.deepEqual(seen, ["attempt 1 failed", "attempt 1 retrying"]);
});
