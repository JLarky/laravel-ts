/**
 * `laravel-rust-notifications-0.1.4/src/sms/telnyx.rs`.
 */

import { post } from "../client/pending.ts";
import { isPermanentStatus } from "../client/error.ts";
import type { TelnyxSender } from "./config.ts";
import { SentSms, type Sms } from "./message.ts";

export class SmsRejection extends Error {
  readonly refused: boolean;

  constructor(message: string, refused: boolean) {
    super(message);
    this.refused = refused;
  }
}

function inProgress(status: number, body: unknown): boolean {
  if (status !== 409) return false;
  const errors = (body as { errors?: { code?: string }[] })?.errors;
  return Array.isArray(errors) && errors.some((error) => error.code === "10036");
}

export async function sendTelnyx(settings: TelnyxSender, sms: Sms): Promise<SentSms> {
  if (settings.key.length === 0) {
    throw new Error("the Telnyx sender has no API key; set `TELNYX_KEY` or `TELNYX_API_KEY`");
  }
  const body: Record<string, string> = {
    to: sms.to().asStr(),
    text: sms.text(),
  };
  const from = sms.from();
  if (from !== undefined) body.from = from;
  if (settings.messagingProfileId !== undefined) {
    body.messaging_profile_id = settings.messagingProfileId;
  } else if (from === undefined) {
    throw new Error(
      "the Telnyx sender needs a `from` number or a messaging profile; set `SMS_FROM` or `TELNYX_MESSAGING_PROFILE_ID`",
    );
  }

  const url = `${settings.endpoint.replace(/\/$/, "")}/v2/messages`;
  let response;
  try {
    response = await post(url)
      .token(settings.key)
      .header("Idempotency-Key", sms.id())
      .json(body)
      .timeout(settings.timeoutMs)
      .send();
  } catch (error) {
    throw new Error("couldn't send the SMS to Telnyx", { cause: error });
  }

  if (!response.successful()) {
    const status = response.status();
    let message = response.text();
    let parsed: { errors?: { detail?: string; title?: string; code?: string }[] } | undefined;
    try {
      parsed = JSON.parse(message) as typeof parsed;
      const first = parsed?.errors?.[0];
      message = first?.detail ?? first?.title ?? message;
    } catch {
      parsed = undefined;
    }
    const refused = status === 409 && !inProgress(status, parsed);
    const detail = `Telnyx rejected the SMS with HTTP ${status}: ${message}`;
    throw new SmsRejection(detail, refused || isPermanentStatus(status));
  }

  const created = response.json<{ data: { id: string } }>();
  return new SentSms(created.data.id);
}