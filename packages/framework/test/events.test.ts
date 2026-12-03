/**
 * Behaviour from `laravel-rust-0.1.4/tests/events.rs` and `tests/event_fakes.rs`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  Created,
  Deleted,
  Dispatcher,
  Updated,
  createDispatcher,
  dispatch,
  dispatchBackground,
  dispatchInstance,
  fake,
  fireModelEvent,
  modelEventKey,
  withoutEvents,
  type Event,
  type EventRegistration,
} from "../src/events/index.ts";
import { App, Context } from "../src/foundation/context.ts";
import type { AppConfig } from "../src/foundation/config.ts";

const config: AppConfig = {
  env: "testing",
  url: "http://localhost",
  debug: true,
  key: undefined,
  database: {},
  host: "0.0.0.0",
  port: 8000,
};

class Records {
  readonly values: string[] = [];
  push(value: string): void {
    this.values.push(value);
  }
}

class OrderPlaced {
  id: number;
  constructor(id: number) {
    this.id = id;
  }
}

class Empty {}

class OtherEvent {}

class Missing {}

function appWithEvents(configure?: (events: Dispatcher) => void): { app: App; dispatcher: Dispatcher } {
  const dispatcher = createDispatcher();
  const app = new App(config);
  app.services.instance(Dispatcher, dispatcher);
  app.services.instance(Records, new Records());
  configure?.(dispatcher);
  return { app, dispatcher };
}

function scope<T>(app: App, fn: () => T | Promise<T>): Promise<T> {
  return Promise.resolve(Context.create(app, undefined).scope(fn));
}

test("listeners run in registration order with container injection", async () => {
  const { app } = appWithEvents((events) => {
    events
      .listen(OrderPlaced, async (event: Event<OrderPlaced>, records: Records) => {
        records.push(String(event.id));
      }, Records)
      .listen(OrderPlaced, async (event: Event<OrderPlaced>, records: Records) => {
        records.push(`receipt ${event.id}`);
      }, Records);
  });
  await scope(app, async () => {
    await dispatch(new OrderPlaced(42), OrderPlaced);
    const records = (await app.services.resolve(Records)).values;
    assert.deepEqual(records, ["42", "receipt 42"]);
  });
});

test("one payload is shared by every listener of one dispatch", async () => {
  let drops = 0;
  const addresses: unknown[] = [];
  class Payload {
    marker: object;
    constructor(marker: object) {
      this.marker = marker;
    }
    drop(): void {
      drops++;
    }
  }
  const { app } = appWithEvents((events) => {
    const add = async (event: Event<Payload>) => {
      addresses.push(event.marker);
      await Promise.resolve();
    };
    events.listen(Payload, add).listen(Payload, add);
  });
  const marker = {};
  await scope(app, async () => {
    const payload = new Payload(marker);
    await dispatch(payload, Payload);
    payload.drop();
  });
  assert.equal(addresses.length, 2);
  assert.equal(addresses[0], marker);
  assert.equal(addresses[1], marker);
  assert.equal(drops, 1);
});

test("the first listener error stops later listeners", async () => {
  const { app } = appWithEvents((events) => {
    events
      .listen(OrderPlaced, async () => {
        throw new Error("audit unavailable");
      })
      .listen(OrderPlaced, async (_event, records: Records) => {
        records.push("must not run");
      }, Records);
  });
  await scope(app, async () => {
    await assert.rejects(dispatch(new OrderPlaced(1), OrderPlaced), /audit unavailable/);
    assert.deepEqual((await app.services.resolve(Records)).values, []);
  });
});

test("missing injection is a dispatch error naming listener and service", async () => {
  async function needsMissing(_: Event<Empty>, _missing: Missing) {}
  const { app } = appWithEvents((events) => {
    events.listen(Empty, needsMissing, Missing);
  });
  await scope(app, async () => {
    await assert.rejects(dispatch(new Empty(), Empty), /needsMissing/);
    await assert.rejects(dispatch(new Empty(), Empty), /Missing/);
    await assert.rejects(dispatch(new Empty(), Empty), /register it/);
  });
});

test("nested dispatches do not deadlock", async () => {
  const { app } = appWithEvents((events) => {
    events
      .listen(Empty, async () => {
        await dispatch(new OrderPlaced(9), OrderPlaced);
      })
      .listen(OrderPlaced, async (event, records: Records) => {
        records.push(String(event.id));
      }, Records);
  });
  await scope(app, async () => {
    await dispatch(new Empty(), Empty);
    assert.deepEqual((await app.services.resolve(Records)).values, ["9"]);
  });
});

test("provider and builder hooks preserve registration order", async () => {
  const { app } = appWithEvents((events) => {
    events
      .listen(Empty, async (_event, records: Records) => {
        records.push("first hook");
      }, Records)
      .listen(Empty, async (_event, records: Records) => {
        records.push("second hook");
      }, Records)
      .listen(Empty, async (_event, records: Records) => {
        records.push("third hook");
      }, Records);
  });
  await scope(app, async () => {
    await dispatch(new Empty(), Empty);
    assert.deepEqual((await app.services.resolve(Records)).values, [
      "first hook",
      "second hook",
      "third hook",
    ]);
  });
});

test("discover is opt-in, sorted, and idempotent", async () => {
  const registrations: EventRegistration[] = [
    {
      name: "z_last",
      register: (events) => {
        events.listen(OrderPlaced, async (event, records: Records) => {
          records.push(`z ${event.id}`);
        }, Records);
      },
    },
    {
      name: "a_first",
      register: (events) => {
        events.listen(OrderPlaced, async (event, records: Records) => {
          records.push(`a ${event.id}`);
        }, Records);
      },
    },
    {
      name: "nested.middle",
      register: (events) => {
        events.listen(OrderPlaced, async (event, records: Records) => {
          records.push(`nested ${event.id}`);
        }, Records);
      },
    },
  ];
  const { app } = appWithEvents((events) => {
    events.listen(OrderPlaced, async (event, records: Records) => {
      records.push(String(event.id));
    }, Records);
    events.discover("test-crate", registrations).discover("test-crate", registrations);
  });
  await scope(app, async () => {
    await dispatch(new OrderPlaced(2), OrderPlaced);
    const values = (await app.services.resolve(Records)).values;
    assert.deepEqual(values, ["2", "a 2", "nested 2", "z 2"]);
  });
});

test("dispatch requires application context", async () => {
  await assert.rejects(dispatch(new Empty(), Empty), /laravel::event::dispatch\(\)/);
});

test("dispatch_background returns before listeners run", async () => {
  const gate = { entered: false, release: Promise.withResolvers<void>() };
  const { app } = appWithEvents((events) => {
    events.listen(OrderPlaced, async (event, records: Records) => {
      gate.entered = true;
      await gate.release.promise;
      records.push(String(event.id));
    }, Records);
  });
  await scope(app, async () => {
    dispatchBackground(new OrderPlaced(21), OrderPlaced);
    assert.equal(gate.entered, false);
    assert.deepEqual((await app.services.resolve(Records)).values, []);
    gate.release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual((await app.services.resolve(Records)).values, ["21"]);
  });
});

test("event fake records dispatches without running listeners", async () => {
  const { app } = appWithEvents((events) => {
    events.listen(OrderPlaced, async (event, records: Records) => {
      records.push(String(event.id));
    }, Records);
  });
  await scope(app, async () => {
    const events = fake();
    events.assertNothingDispatched();
    await dispatch(new OrderPlaced(42), OrderPlaced);
    await dispatch(new OrderPlaced(13), OrderPlaced);
    await dispatch(new OtherEvent(), OtherEvent);
    events
      .assertDispatched(OrderPlaced)
      .assertDispatchedWhere(OrderPlaced, (e) => e.id === 42)
      .assertDispatchedTimes(OrderPlaced, 2)
      .assertDispatched(OtherEvent);
    assert.deepEqual(
      events.dispatched(OrderPlaced).map((e) => e.id),
      [42, 13],
    );
    assert.deepEqual((await app.services.resolve(Records)).values, []);
    events.dispose();
    await dispatch(new OrderPlaced(99), OrderPlaced);
    assert.deepEqual((await app.services.resolve(Records)).values, ["99"]);
  });
});

test("fake only and except filter recorded types", async () => {
  const { app } = appWithEvents((events) => {
    events.listen(OrderPlaced, async (event, records: Records) => {
      records.push(String(event.id));
    }, Records);
  });
  await scope(app, async () => {
    const selected = fake().only(OtherEvent);
    await dispatch(new OrderPlaced(1), OrderPlaced);
    selected.assertNothingDispatched();
    await dispatch(new OtherEvent(), OtherEvent);
    selected.assertDispatchedTimes(OtherEvent, 1);
    assert.deepEqual((await app.services.resolve(Records)).values, ["1"]);
    selected.dispose();

    const excepted = fake().except(OrderPlaced);
    await dispatch(new OrderPlaced(2), OrderPlaced);
    await dispatch(new Empty(), Empty);
    excepted.assertNotDispatched(OrderPlaced).assertDispatchedTimes(Empty, 1);
    assert.deepEqual((await app.services.resolve(Records)).values, ["1", "2"]);
    excepted.dispose();
  });
});

test("without_events mutes model lifecycle dispatch", async () => {
  class User {
    id: number;
    constructor(id: number) {
      this.id = id;
    }
  }
  const keys = modelEventKey(User);
  const seen: string[] = [];
  const { app } = appWithEvents((events) => {
    events.listen(keys.created, async () => {
      seen.push("created");
    });
    events.listen(keys.updated, async () => {
      seen.push("updated");
    });
    events.listen(keys.deleted, async () => {
      seen.push("deleted");
    });
  });
  const user = new User(1);
  await scope(app, async () => {
    await fireModelEvent(new Created(user), keys.created);
    assert.deepEqual(seen, ["created"]);
    await withoutEvents(async () => {
      await fireModelEvent(new Updated(user), keys.updated);
      await fireModelEvent(new Deleted(user), keys.deleted);
    });
    assert.deepEqual(seen, ["created"]);
  });
});

test("dispatchInstance dispatches like #[derive(Event)]", async () => {
  const { app } = appWithEvents((events) => {
    events.listen(OrderPlaced, async (event, records: Records) => {
      records.push(String(event.id));
    }, Records);
  });
  await scope(app, async () => {
    const order = new OrderPlaced(7);
    await dispatchInstance(order, OrderPlaced);
    assert.deepEqual((await app.services.resolve(Records)).values, ["7"]);
  });
});

test("listenAtDispatch listeners are registered", async () => {
  const { app } = appWithEvents((events) => {
    events
      .listenAtDispatch(OrderPlaced, async (_event, records: Records) => {
        records.push("at-dispatch");
      }, Records)
      .listen(OrderPlaced, async (_event, records: Records) => {
        records.push("normal");
      }, Records);
  });
  const dispatcher = app.services.built(Dispatcher)!;
  assert.equal(dispatcher.runsAtDispatch(OrderPlaced), true);
  await scope(app, async () => {
    await dispatch(new OrderPlaced(1), OrderPlaced);
    assert.deepEqual((await app.services.resolve(Records)).values, ["at-dispatch", "normal"]);
  });
});