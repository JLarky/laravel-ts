import { json } from "@laravel-ts/framework/http";
import { Chirp } from "../../models/index.ts";

// Mirrors laravel-rust/src/http/handlers/chirps.rs
export async function index() {
  const chirps = await Chirp.query()
    .with(Chirp.author)
    .orderBy("id", "desc")
    .paginate(50);
  return json(chirps);
}

// `{chirp}` is route-model bound: framework resolves it or returns Laravel's 404.
export async function show({ chirp }: { chirp: Chirp }) {
  await chirp.load(Chirp.author);
  return json(chirp);
}
