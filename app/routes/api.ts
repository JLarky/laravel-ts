import type { Router } from "@laravel-ts/framework/http";
import { Chirp } from "../models/index.ts";
import * as chirps from "../http/handlers/chirps.ts";

export function routes(route: Router) {
  route.get("/chirps", chirps.index);
  route.get("/chirps/{chirp}", chirps.show).bind("chirp", Chirp);
}
