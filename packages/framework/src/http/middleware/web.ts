/**
 * The `web` group (`defaults.rs`): `EncryptCookies`, `StartSession`, `PreventRequestForgery`.
 * `routes()` is group-less and `api()` uses the empty `api` group, so chirper's routes never
 * enter here. `Routing.web` is what opts a route in.
 */

export { EncryptCookies } from "../../cookie/encrypt.ts";
export { StartSession } from "../../session/middleware.ts";
export { PreventRequestForgery } from "../../session/forgery.ts";
