# Events parity: laravel-ts vs Laravel Rust (`laravel-rust-events-0.1.4`)

## Ported

| Rust | TypeScript |
| --- | --- |
| `Event<T>` shared handle (`event/mod.rs:160-198`) | `wrapEvent` / `Event<T>` proxy on one payload |
| `TypeId` listener keys | `EventKey<E>` event classes |
| `Dispatcher::listen` / `listen_at_dispatch` | `Dispatcher.listen` / `listenAtDispatch` |
| `dispatch` / `dispatch_background` | `dispatch` / `dispatchBackground` (microtask, same context) |
| `event::fake` / `EventFake` assertions | `fake` / `EventFake` |
| `model::without_events` / `fire` (`lifecycle.rs:405-439`) | `withoutEvents` / `fireModelEvent` |
| `Created` / `Updated` / `Deleted` event types | Same classes in `events/lifecycle.ts` |
| `ApplicationBuilder::with_events` | `Application.configure().withEvents(...)` |
| `Dispatcher::discover` (inventory) | `Dispatcher.discover(crate, EventRegistration[])` |

## Skipped (and why)

| Feature | Reason |
| --- | --- |
| `#[listener]` / `#[derive(Event)]` macros | No proc macros; use classes + explicit `listen` / `dispatch(event, EventClass)` |
| Queued listeners (`queued.rs`, queue push) | Queue crate not ported; `pushQueuedListener` throws |
| Broadcasting (`broadcast::dispatch`) | Not on chirper slice; dispatch runs listeners only |
| Transaction hold / `after_commit` (`mod.rs:489-518`) | DB `after_commit` not ported; listeners run immediately |
| `dispatch_background` Tokio admission / shutdown | Uses `queueMicrotask` + error logging |
| Wildcard / string event names | Rust has none |

Model create/update/delete in `@laravel-ts/framework/db` are not implemented yet; lifecycle events fire only when `fireModelEvent` is called (tested). The chirper GET path is unchanged.