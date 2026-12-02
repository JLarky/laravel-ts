import { Application } from "@laravel-ts/framework/foundation";
import * as api from "./routes/api.ts";
import { migrations } from "./database/migrations/index.ts";

// Mirrors laravel-rust/src/app.rs
export function configure() {
  return Application.configure()
    .withMigrations(migrations)
    .withRouting((routing) =>
      routing
        .api(api.routes)
        .apiPrefix("/api/v1")
        .routes((route) => {
          route.get("/up", () => new Response(null, { status: 200 }));
        }),
    );
}
