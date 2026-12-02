import { configure } from "./app.ts";

// `serve` | `migrate [--force]` — same CLI surface as chirper-laravel-rust.
await configure().create().runCli();
