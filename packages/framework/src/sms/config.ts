/**
 * `laravel-rust-core-0.1.4/src/config/sms.rs`.
 */

export interface TelnyxSender {
  readonly kind: "telnyx";
  readonly key: string;
  readonly messagingProfileId?: string;
  readonly from?: string;
  readonly endpoint: string;
  readonly timeoutMs: number;
}

export type SenderConfig = TelnyxSender | { readonly kind: "log" };

export interface SmsConfig {
  default: string;
  from?: string;
  queueConnection?: string;
  queue?: string;
  senders: Record<string, SenderConfig>;
}

export function telnyxSender(
  key: string,
  partial: Partial<Omit<TelnyxSender, "kind" | "key">> = {},
): TelnyxSender {
  return {
    kind: "telnyx",
    key,
    endpoint: "https://api.telnyx.com",
    timeoutMs: 10_000,
    ...partial,
  };
}

export function defaultSmsConfig(): SmsConfig {
  return {
    default: "log",
    senders: {
      telnyx: telnyxSender(""),
      log: { kind: "log" },
    },
  };
}

export function smsFromEnv(env: Record<string, string | undefined>): SmsConfig {
  const base = defaultSmsConfig();
  const key = env.TELNYX_KEY ?? env.TELNYX_API_KEY ?? "";
  return {
    default: env.SMS_SENDER ?? base.default,
    from: env.SMS_FROM,
    queueConnection: env.SMS_QUEUE_CONNECTION,
    queue: env.SMS_QUEUE,
    senders: {
      ...base.senders,
      telnyx: telnyxSender(key, {
        messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID,
      }),
    },
  };
}

export function senderConfig(config: SmsConfig, name: string): SenderConfig {
  const sender = config.senders[name];
  if (sender === undefined) throw new Error(`SMS sender \`${name}\` isn't defined`);
  return sender;
}