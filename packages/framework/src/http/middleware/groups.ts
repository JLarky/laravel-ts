import { MiddlewareGroup } from "../pipeline.ts";
import { ConvertEmptyStringsToNull, TrimStrings } from "./input.ts";
import { HandleCors } from "./cors.ts";
import { SecurityHeaders } from "./security.ts";
import { SpoofMethods } from "./spoofing.ts";
import { TrustHosts } from "./hosts.ts";
import { EncryptCookies, PreventRequestForgery, StartSession } from "./web.ts";

/**
 * Global middleware, in the order `defaults.rs` registers them. Built once per application,
 * then reused for every request. `TrustHosts` reads `env` and `APP_URL` from the request state
 * the kernel attached, the way Rust reads `shared_config` off the request.
 */
export function globalMiddleware(): MiddlewareGroup {
  return new MiddlewareGroup()
    .with(new SecurityHeaders())
    .with(new TrustHosts())
    .with(new HandleCors())
    .with(new SpoofMethods())
    .with(new TrimStrings())
    .with(new ConvertEmptyStringsToNull());
}

/** `MiddlewareConfig::api`. Rust's default api group is empty. */
export function apiGroup(): MiddlewareGroup {
  return new MiddlewareGroup();
}

/** `MiddlewareConfig::web`, present and unused by chirper's routes. */
export function webGroup(): MiddlewareGroup {
  return new MiddlewareGroup()
    .with(new EncryptCookies())
    .with(new StartSession())
    .with(new PreventRequestForgery());
}

/** One web group and one api group for the process, matching a boot-time `MiddlewareConfig`. */
export const webMiddleware = webGroup();
export const apiMiddleware = apiGroup();
