import type { Model, ModelClass } from "./model.ts";

/** A relation declared as a static property of a model, e.g. `static author = belongsTo(() => Author)`. */
export abstract class Relation {
  #name?: string;

  /** The relation's key on `owner`: the name of the static property that holds it (`"author"`). */
  name(owner: ModelClass): string {
    if (this.#name) return this.#name;
    for (let cls: object | null = owner; cls && cls !== Function.prototype; cls = Object.getPrototypeOf(cls)) {
      for (const key of Object.getOwnPropertyNames(cls)) {
        if ((cls as Record<string, unknown>)[key] === this) return (this.#name = key);
      }
    }
    throw new Error(`relation is not a static property of ${owner.name}`);
  }

  /** Load the relation for all `parents` (instances of `owner`) in one batched query. */
  abstract eagerLoad(owner: ModelClass, parents: Model[]): Promise<void>;
}

/**
 * The child holds the parent's key: `Chirp.author` reads `chirps.author_id` and finds `authors.id`.
 * Loading fails if a foreign key has no parent row, as `BelongsTo<T>` does in Laravel Rust.
 */
export class BelongsTo extends Relation {
  private readonly related: () => ModelClass;
  private readonly foreignKeyName?: string;
  private readonly ownerKeyName?: string;

  constructor(related: () => ModelClass, foreignKeyName?: string, ownerKeyName?: string) {
    super();
    this.related = related;
    this.foreignKeyName = foreignKeyName;
    this.ownerKeyName = ownerKeyName;
  }

  override async eagerLoad(owner: ModelClass, parents: Model[]): Promise<void> {
    if (parents.length === 0) return;
    const name = this.name(owner);
    const related = this.related();
    const ownerKey = this.ownerKeyName ?? related.primaryKey;
    const foreignKey = this.foreignKeyName ?? `${name}_${ownerKey}`;

    const keys = new Set<unknown>();
    for (const parent of parents) {
      const key = (parent as unknown as Record<string, unknown>)[foreignKey];
      if (key !== null && key !== undefined) keys.add(key);
    }

    const byKey = new Map<unknown, Model>();
    if (keys.size > 0) {
      const models = await related.query().whereIn(ownerKey, [...keys] as never[]).get();
      for (const model of models) byKey.set((model as unknown as Record<string, unknown>)[ownerKey], model);
    }

    for (const parent of parents) {
      const key = (parent as unknown as Record<string, unknown>)[foreignKey];
      const found = byKey.get(key);
      if (!found) {
        throw new Error(`${owner.name}.${name}: no ${related.name} found for ${owner.table}.${foreignKey} = ${key}`);
      }
      (parent as unknown as Record<string, unknown>)[name] = found;
    }
  }
}

/** Declare a belongs-to relation. The foreign key is `{relation}_id` unless given. */
export function belongsTo(related: () => ModelClass, foreignKey?: string, ownerKey?: string): BelongsTo {
  return new BelongsTo(related, foreignKey, ownerKey);
}
