import { Builder } from "./builder.ts";
import type { Row, Value } from "./driver.ts";
import type { Relation } from "./relation.ts";

export type ModelClass<M extends Model = Model> = {
  new (): M;
  table: string;
  primaryKey: string;
  hydrate(row: Row, connection?: string): M;
  query(): Builder<M>;
  name: string;
};

/**
 * Base class of models. Columns are plain own properties (declared in subclasses with `declare`),
 * loaded relations are own properties added after them, so `toJSON()` yields columns in table order
 * followed by loaded relations — the shape Laravel Rust's `#[model]` structs serialise to.
 *
 * `#[model]` adds a hidden `__connection` field that records which connection the model was read
 * from (`model-macros/src/model.rs:634`, `model/query.rs::__Connection`); this port keeps it as a
 * non-enumerable own property, so it takes part in clones but never in JSON.
 */
export class Model {
  /** The table's name. */
  static table: string = "";
  static primaryKey: string = "id";

  /**
   * A model from a database row. `connection` is the name of the connection the query read the
   * row from, recorded on the model as Rust's `FromRow::__read_from` does (`neutral/row.rs:80`).
   */
  static hydrate<T extends typeof Model>(this: T, row: Row, connection?: string): InstanceType<T> {
    const model = new this() as InstanceType<T>;
    Object.assign(model, row);
    if (connection !== undefined) {
      Object.defineProperty(model, "__connection", { value: connection, enumerable: false });
    }
    return model;
  }

  /** A query on the model's table that returns models. */
  static query<T extends typeof Model>(this: T): Builder<InstanceType<T>> {
    if (!this.table) throw new Error(`${this.name} has no \`static table\``);
    return new Builder<InstanceType<T>>(this.table, this as unknown as ModelClass);
  }

  static find<T extends typeof Model>(this: T, id: Value): Promise<InstanceType<T> | null> {
    return this.query().find(id);
  }

  static all<T extends typeof Model>(this: T): Promise<InstanceType<T>[]> {
    return this.query().get();
  }

  /**
   * Route-model binding: the model whose key is `value` (a path segment), or null so the router can
   * answer 404. Keys are integers; anything else (`abc`, `1abc`, `-1`) is not found, never coerced
   * by the database.
   */
  static async resolveRouteBinding<T extends typeof Model>(this: T, value: string): Promise<InstanceType<T> | null> {
    if (!/^[0-9]{1,18}$/.test(value)) return null;
    return this.query().where(this.primaryKey, Number(value)).first();
  }

  /** Load relations onto this model (`await chirp.load(Chirp.author)`). */
  async load(...relations: Relation[]): Promise<this> {
    const owner = this.constructor as unknown as ModelClass;
    for (const relation of relations) await relation.eagerLoad(owner, [this]);
    return this;
  }

  /** The model's columns, then its loaded relations (which nest through their own `toJSON`). */
  toJSON(): Record<string, unknown> {
    return { ...(this as object) } as Record<string, unknown>;
  }
}

/**
 * The `#[model]` derive's `Clone`: every field, including the hidden connection record that
 * `Object.assign` leaves behind because it isn't enumerable. Eager loading copies a shared related
 * model for every parent but the last one, as `relation.rs::distribute` does.
 */
export function cloneModel<M extends Model>(model: M): M {
  const clone = Object.create(Object.getPrototypeOf(model)) as M;
  Object.assign(clone, model);
  const connection = (model as { __connection?: string }).__connection;
  if (connection !== undefined) {
    Object.defineProperty(clone, "__connection", { value: connection, enumerable: false });
  }
  return clone;
}
