/**
 * `laravel-rust-notifications-0.1.4/src/slack/interaction.rs`.
 */

import { Encrypter } from "../crypt/encrypter.ts";
import { hmacVerify } from "../crypt/hmac.ts";
import { Context } from "../foundation/context.ts";
import { HttpError } from "../http/response.ts";
import { dispatch } from "../queue/dispatch.ts";
import { job } from "../queue/job.ts";
import type { Attempt } from "../queue/attempt.ts";
import { actionRegistry } from "./action.ts";
import { Message } from "./message.ts";
import { post } from "../client/pending.ts";

export interface InteractionData {
  userId: string;
  teamId?: string;
  channelId: string;
  messageTs: string;
  responseUrl?: string;
  selectedUser?: string;
  selectedConversation?: string;
}

export function interactionFromData(data: InteractionData): Interaction {
  return new Interaction(data);
}

export class Interaction {
  readonly #userId: string;
  readonly #teamId?: string;
  readonly #channelId: string;
  readonly #messageTs: string;
  readonly #responseUrl?: string;
  readonly #selectedUser?: string;
  readonly #selectedConversation?: string;

  constructor(fields: InteractionData) {
    this.#userId = fields.userId;
    this.#teamId = fields.teamId;
    this.#channelId = fields.channelId;
    this.#messageTs = fields.messageTs;
    this.#responseUrl = fields.responseUrl;
    this.#selectedUser = fields.selectedUser;
    this.#selectedConversation = fields.selectedConversation;
  }

  userId(): string {
    return this.#userId;
  }

  teamId(): string | undefined {
    return this.#teamId;
  }

  channelId(): string {
    return this.#channelId;
  }

  messageTs(): string {
    return this.#messageTs;
  }

  selectedUser(): string | undefined {
    return this.#selectedUser;
  }

  selectedConversation(): string | undefined {
    return this.#selectedConversation;
  }

  toData(): InteractionData {
    return {
      userId: this.#userId,
      teamId: this.#teamId,
      channelId: this.#channelId,
      messageTs: this.#messageTs,
      responseUrl: this.#responseUrl,
      selectedUser: this.#selectedUser,
      selectedConversation: this.#selectedConversation,
    };
  }

  async reply(message: Message | string): Promise<void> {
    const body = (message instanceof Message ? message : Message.new(message)).checked();
    body.response_type = "ephemeral";
    body.replace_original = false;
    await this.#respond(body);
  }

  async update(message: Message | string): Promise<void> {
    const body = (message instanceof Message ? message : Message.new(message)).checked();
    body.replace_original = true;
    await this.#respond(body);
  }

  async delete(): Promise<void> {
    await this.#respond({ delete_original: true });
  }

  async #respond(body: Record<string, unknown>): Promise<void> {
    const url = this.#responseUrl;
    if (url === undefined) {
      throw new Error("this Slack interaction has no response URL to reply to");
    }
    const config = Context.expect("laravel::slack::interaction()").app().config.slack!;
    let response;
    try {
      response = await post(url).json(body).timeout(config.timeoutMs).send();
    } catch {
      throw new Error("couldn't send the reply to Slack: no response arrived");
    }
    if (!response.successful()) {
      throw new Error(`Slack refused the reply with HTTP ${response.status()}: ${response.text()}`);
    }
  }
}

class SlackHandleJob {
  name = "";
  payload = "";
}

const handleJob = job(SlackHandleJob, {
  name: "laravel.slack.action.v1",
  async handle(instance, _attempt: Attempt) {
    const context = Context.expect("slack action job");
    const encrypter = context.app().encrypter;
    if (!(encrypter instanceof Encrypter)) throw new Error("the application has no key");
    const [name, actionValue, interactionData] = JSON.parse(encrypter.decryptString(instance.payload)) as [
      string,
      string,
      InteractionData,
    ];
    const registration = actionRegistry().get(name);
    if (registration === undefined) return;
    await registration.dispatch(actionValue, interactionFromData(interactionData));
  },
});

export function verifySlackSignature(
  secret: string,
  headers: Headers,
  body: string,
  nowMs = Date.now(),
): void {
  const timestamp = headers.get("x-slack-request-timestamp");
  const signature = headers.get("x-slack-signature");
  if (timestamp === null || signature === null || !signature.startsWith("v0=")) {
    throw new HttpError(401, "the request isn't signed by Slack");
  }
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(nowMs / 1000 - seconds) > 5 * 60) {
    throw new HttpError(401, "the Slack request is more than five minutes old");
  }
  const hex = signature.slice("v0=".length);
  if (!hmacVerify(secret, [`v0:${timestamp}:${body}`], hex)) {
    throw new HttpError(401, "the request isn't signed by Slack");
  }
}

export async function interactions(request: Request): Promise<Response> {
  const config = Context.expect("laravel::slack::interactions()").app().config.slack!;
  const secret = config.signingSecret?.trim();
  if (secret === undefined || secret.length === 0) {
    throw new HttpError(500, "Slack interactions need a signing secret; set `SLACK_SIGNING_SECRET`");
  }
  const body = await request.text();
  verifySlackSignature(secret, request.headers, body);
  const params = new URLSearchParams(body);
  const payloadRaw = params.get("payload");
  if (payloadRaw === null) throw new HttpError(400, "the Slack interaction payload is malformed");
  let payload: SlackPayload;
  try {
    payload = JSON.parse(payloadRaw) as SlackPayload;
  } catch {
    throw new HttpError(400, "the Slack interaction payload is malformed");
  }
  const action = payloadIntoAction(payload);
  if (action !== undefined) {
    const context = Context.expect("laravel::slack::interactions()");
    const encrypter = context.app().encrypter;
    if (!(encrypter instanceof Encrypter)) throw new HttpError(500, "the application has no key");
    const jobInstance = new handleJob.ctor();
    jobInstance.name = action.registration.name;
    const interactionData = action.interaction.toData();
    jobInstance.payload = encrypter.encryptString(
      JSON.stringify([action.registration.name, action.value, interactionData]),
    );
    await dispatch(jobInstance).send();
  }
  return new Response("", { status: 200 });
}

interface SlackPayload {
  type: string;
  user: { id: string; team_id?: string };
  team?: { id: string };
  container?: { channel_id?: string; message_ts?: string };
  response_url?: string;
  actions?: {
    type: string;
    action_id: string;
    value?: string;
    selected_option?: { value: string };
    selected_user?: string;
    selected_conversation?: string;
  }[];
}

function payloadIntoAction(
  payload: SlackPayload,
): { registration: import("./action.ts").ActionRegistration; value: string; interaction: Interaction } | undefined {
  if (payload.type !== "block_actions") return undefined;
  const used = payload.actions?.[0];
  if (used === undefined) return undefined;
  const split = used.action_id.split("#");
  const name = split[0]!;
  const rest = split.slice(1).join("#");
  const registration = actionRegistry().get(name);
  if (registration === undefined) return undefined;
  let value: string | undefined;
  if (used.type === "users_select" || used.type === "conversations_select") value = rest;
  else if (used.type === "static_select" || used.type === "overflow") value = used.selected_option?.value;
  else value = used.value;
  if (value === undefined) return undefined;
  const container = payload.container;
  if (container?.channel_id === undefined || container.message_ts === undefined) {
    throw new HttpError(400, "the Slack interaction payload is malformed");
  }
  const interaction = new Interaction({
    userId: payload.user.id,
    teamId: payload.team?.id ?? payload.user.team_id,
    channelId: container.channel_id,
    messageTs: container.message_ts,
    responseUrl: payload.response_url,
    selectedUser: used.selected_user,
    selectedConversation: used.selected_conversation,
  });
  return { registration, value, interaction };
}