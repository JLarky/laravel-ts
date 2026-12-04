import { FakeStack } from "../events/fake-stack.ts";
import type { Recording } from "./fake.ts";

export const FAKES_PART = Symbol("laravel.http.client.Fakes");

export type Fakes = FakeStack<Recording>;

export function fakesFor(app: { parts: Map<unknown, unknown> }): Fakes {
  let stack = app.parts.get(FAKES_PART) as Fakes | undefined;
  if (!stack) {
    stack = new FakeStack<Recording>();
    app.parts.set(FAKES_PART, stack);
  }
  return stack;
}