import { generateKey } from "../src/crypt/index.ts";
import type { AppConfig } from "../src/foundation/config.ts";
import { defaultSmsConfig, telnyxSender } from "../src/sms/index.ts";

export function withTelnyxSms(config: AppConfig, partial: Partial<NonNullable<AppConfig["sms"]>> = {}): AppConfig {
  return {
    ...config,
    key: config.key ?? generateKey(),
    sms: {
      ...defaultSmsConfig(),
      default: "telnyx",
      from: "+15555550100",
      senders: {
        ...defaultSmsConfig().senders,
        telnyx: telnyxSender("KEY_TEST"),
      },
      ...partial,
    },
  };
}