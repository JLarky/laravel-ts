/**
 * SES API v2 `SendEmail` as raw MIME (`mail/ses.rs`). Uses global `fetch`, not the HTTP client,
 * so a local test server receives the call and `client.fake()` does not. Missing credentials
 * fail the send. A 4xx other than 408, 409, or 429 is permanent.
 */

import { isPermanentStatus } from "../client/error.ts";
import type { SesConfig } from "./config.ts";
import type { Email, SentMessage } from "./email.ts";
import { MailError, fail } from "./error.ts";
import { sign } from "./sigv4.ts";
import type { Transport } from "./transport.ts";

export class SesTransport implements Transport {
  readonly settings: SesConfig;

  constructor(settings: SesConfig) {
    this.settings = settings;
  }

  async send(email: Email): Promise<SentMessage> {
    if (email.html === undefined && email.text === undefined) {
      throw fail("SES needs an `html` or `text` body");
    }
    const credentials = this.settings.credentials;
    if (credentials === undefined || credentials.key === "" || credentials.secret === "") {
      throw fail("the SES mailer has no credentials; set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`");
    }
    const region = this.settings.region || "us-east-1";
    const endpoint = (this.settings.endpoint ?? `https://email.${region}.amazonaws.com`).replace(/\/+$/, "");
    const url = `${endpoint}/v2/email/outbound-emails`;
    const destination: Record<string, string[]> = {};
    if (email.to.length > 0) destination.ToAddresses = email.to.map((address) => address.email);
    if (email.cc.length > 0) destination.CcAddresses = email.cc.map((address) => address.email);
    if (email.bcc.length > 0) destination.BccAddresses = email.bcc.map((address) => address.email);
    const body: Record<string, unknown> = {
      FromEmailAddress: email.from.email,
      Destination: destination,
      Content: { Raw: { Data: bytesToBase64(await email.toMime()) } },
    };
    if (email.tags.length > 0) {
      body.EmailTags = email.tags.map(([name, value]) => ({ Name: name, Value: value }));
    }
    if (this.settings.configurationSet) body.ConfigurationSetName = this.settings.configurationSet;
    const encoded = JSON.stringify(body);
    const headers = await sign({
      method: "POST",
      url,
      region,
      service: "ses",
      body: encoded,
      key: credentials.key,
      secret: credentials.secret,
      token: credentials.token,
    });
    let response: globalThis.Response;
    try {
      response = await fetch(url, { method: "POST", headers, body: encoded });
    } catch (error) {
      throw fail(`SES didn't send the email: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      const text = await response.text();
      const message = `SES didn't send the email: HTTP ${response.status} ${text}`;
      throw new MailError(500, message, isPermanentStatus(response.status));
    }
    const created = await response.json() as { MessageId?: string };
    const { SentMessage } = await import("./email.ts");
    return created.MessageId ? new SentMessage(created.MessageId) : new SentMessage();
  }
}

function bytesToBase64(data: Uint8Array): string {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary);
}
