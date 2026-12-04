/**
 * A flag found by its stored name while the application runs (`feature/any.rs`).
 */

import { HttpError } from "../http/response.ts";
import {
  currentRegistration,
  definedRegistrations,
  keyOf,
  values,
  write,
  writeEveryone,
  writeEveryoneJson,
  writeJson,
} from "./check.ts";
import type { Registration } from "./registry.ts";
import { Global, type HasFeatures, type ScopeCtor } from "./types.ts";

type Kind = { readonly tag: "defined"; readonly flag: Registration } | { readonly tag: "external"; readonly name: string };

/** A flag found by its stored name (`any.rs:46`). */
export class AnyFlag {
  readonly #kind: Kind;

  private constructor(kind: Kind) {
    this.#kind = kind;
  }

  static defined(flag: Registration): AnyFlag {
    return new AnyFlag({ tag: "defined", flag });
  }

  static external(name: string): AnyFlag {
    return new AnyFlag({ tag: "external", name });
  }

  name(): string {
    return this.#kind.tag === "defined" ? this.#kind.flag.name : this.#kind.name;
  }

  isExternal(): boolean {
    return this.#kind.tag === "external";
  }

  isRich(): boolean {
    return this.#kind.tag === "defined" ? this.#kind.flag.rich : false;
  }

  isFor<S extends HasFeatures>(ctor: ScopeCtor<S>): boolean {
    if (this.#kind.tag === "external") return true;
    return this.#kind.flag.scope === ctor;
  }

  registration(): Registration | undefined {
    return this.#kind.tag === "defined" ? this.#kind.flag : undefined;
  }

  expectScope<S extends HasFeatures>(ctor: ScopeCtor<S>, ctorName: string): Registration {
    const flag = this.#kind.tag === "defined" ? this.#kind.flag : undefined;
    if (flag === undefined) {
      throw new HttpError(500, `the \`${this.name()}\` flag is external`);
    }
    if (flag.scope !== ctor) {
      throw new HttpError(
        500,
        `the \`${flag.name}\` flag is checked for \`${flag.scopeName}\`, not \`${ctorName}\``,
      );
    }
    return flag;
  }

  activeJson(): unknown {
    if (this.isRich()) {
      throw new HttpError(
        500,
        `the \`${this.name()}\` flag has a rich value, so it activates with \`activate_with\``,
      );
    }
    return true;
  }

  withJson(value: unknown): unknown {
    if (!this.isRich() && !this.isExternal()) {
      throw new HttpError(500, `the \`${this.name()}\` flag is a \`bool\`, so it activates with \`activate\``);
    }
    if (value === false) {
      throw new HttpError(422, `The \`${this.name()}\` flag's value can't be \`false\`. Deactivate it instead.`);
    }
    return value;
  }

  async valueFor<S extends HasFeatures>(ctor: ScopeCtor<S>, ctorName: string, scope: S | undefined): Promise<unknown> {
    if (this.#kind.tag === "defined") {
      const flag = this.expectScope(ctor, ctorName);
      const result = await values([[flag, scope]], []);
      return result[this.name()];
    }
    const result = await values([], [[this.#kind.name, keyOf(scope)]]);
    return result[this.name()];
  }

  async writeFor<S extends HasFeatures>(
    ctor: ScopeCtor<S>,
    ctorName: string,
    scope: S | undefined,
    value: unknown | undefined,
  ): Promise<void> {
    if (this.#kind.tag === "defined") {
      const flag = this.expectScope(ctor, ctorName);
      if (value === undefined) await write(flag, scope, flag.inactive(), true);
      else await write(flag, scope, flag.decodeWrite(value));
      return;
    }
    await writeJson(this.#kind.name, keyOf(scope), value);
  }

  async writeEveryone(value: unknown | undefined): Promise<void> {
    if (this.#kind.tag === "defined") {
      if (value === undefined) await writeEveryone(this.#kind.flag, this.#kind.flag.inactive(), true);
      else await writeEveryone(this.#kind.flag, this.#kind.flag.decodeWrite(value));
      return;
    }
    await writeEveryoneJson(this.#kind.name, value);
  }
}

/** Find the flag with this stored name (`any.rs:141`). */
export function find(name: string): AnyFlag | undefined {
  const flag = currentRegistration(name);
  return flag === undefined ? undefined : AnyFlag.defined(flag);
}

/** The defined name that differs from `name` only by `-` and `_` (`any.rs:150`). */
export function similar(name: string): string | undefined {
  const unify = (value: string) => value.replaceAll("-", "_");
  const wanted = unify(name);
  const names = definedRegistrations().map((flag) => flag.name);
  return names.find((defined) => defined !== name && unify(defined) === wanted);
}

/** Every flag the application defines, sorted by stored name (`any.rs:165`). */
export function defined(): AnyFlag[] {
  return definedRegistrations().map((flag) => AnyFlag.defined(flag));
}

export function isActiveJson(value: unknown): boolean {
  return value !== false;
}
