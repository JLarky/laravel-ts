import type { Database } from "./connection.ts";
import { quote } from "./builder.ts";
import type { Value } from "./driver.ts";

const TIME_PRECISION = (): number => {
  const raw = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.DB_TIME_PRECISION;
  return raw ? Number(raw) : 6; // Laravel Rust's default `time_precision`
};

function pluralize(word: string): string {
  if (/[^aeiou]y$/i.test(word)) return word.slice(0, -1) + "ies";
  if (/(s|x|z|ch|sh)$/i.test(word)) return word + "es";
  return word + "s";
}

type OnAction = "cascade" | "restrict" | "set null" | "no action";

export class ForeignKeyDefinition {
  #references = "id";
  #on?: string;
  #onDelete?: OnAction;
  #onUpdate?: OnAction;

  readonly column: string;

  constructor(column: string, table: string) {
    this.column = column;
    this.#on = table;
  }

  references(column: string): this {
    this.#references = column;
    return this;
  }
  on(table: string): this {
    this.#on = table;
    return this;
  }
  cascadeOnDelete(): this {
    this.#onDelete = "cascade";
    return this;
  }
  restrictOnDelete(): this {
    this.#onDelete = "restrict";
    return this;
  }
  nullOnDelete(): this {
    this.#onDelete = "set null";
    return this;
  }
  cascadeOnUpdate(): this {
    this.#onUpdate = "cascade";
    return this;
  }

  /** `constraint {table}_{column}_foreign foreign key (...) references ...` */
  compile(table: string): string {
    const name = `${table}_${this.column}_foreign`.toLowerCase().replace(/[.-]/g, "_");
    let sql = `constraint ${quote(name)} foreign key (${quote(this.column)}) references ${quote(this.#on!)} (${quote(this.#references)})`;
    if (this.#onDelete) sql += ` on delete ${this.#onDelete}`;
    if (this.#onUpdate) sql += ` on update ${this.#onUpdate}`;
    return sql;
  }
}

export class ColumnDefinition {
  #nullable = false;
  #unsigned: boolean;
  #default?: { value: Value | { raw: string } };
  #unique = false;
  #autoIncrement = false;
  #foreign?: ForeignKeyDefinition;

  readonly name: string;
  private readonly type: string;
  private readonly blueprint: Blueprint;

  constructor(
    name: string,
    type: string,
    blueprint: Blueprint,
    options: { unsigned?: boolean; autoIncrement?: boolean } = {},
  ) {
    this.name = name;
    this.type = type;
    this.blueprint = blueprint;
    this.#unsigned = options.unsigned ?? false;
    this.#autoIncrement = options.autoIncrement ?? false;
  }

  nullable(value = true): this {
    this.#nullable = value;
    return this;
  }
  unsigned(): this {
    this.#unsigned = true;
    return this;
  }
  default(value: Value): this {
    this.#default = { value };
    return this;
  }
  useCurrent(): this {
    this.#default = { value: { raw: `current_timestamp(${TIME_PRECISION()})` } };
    return this;
  }
  unique(): this {
    this.#unique = true;
    return this;
  }

  /** Add a foreign key to the `id` of the table this column's name points to (`author_id` → `authors`). */
  constrained(table?: string): ForeignKeyDefinition {
    const target = table ?? pluralize(this.name.replace(/_id$/, ""));
    return this.references(target);
  }

  /** Add a foreign key to `id` on `table`. */
  references(table: string): ForeignKeyDefinition {
    this.#foreign = new ForeignKeyDefinition(this.name, table);
    this.blueprint.addForeign(this.#foreign);
    return this.#foreign;
  }

  compile(): string {
    let sql = `${quote(this.name)} ${this.type}`;
    if (this.#unsigned) sql += " unsigned";
    sql += this.#nullable ? " null" : " not null";
    if (this.#default) {
      const value = this.#default.value;
      if (value !== null && typeof value === "object" && "raw" in value) sql += ` default ${value.raw}`;
      else sql += ` default ${literal(value as Value)}`;
    }
    if (this.#autoIncrement) sql += " auto_increment primary key";
    return sql;
  }

  get isUnique(): boolean {
    return this.#unique;
  }
}

function literal(value: Value): string {
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  return `'${String(value).replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

export class Blueprint {
  readonly columns: ColumnDefinition[] = [];
  readonly foreigns: ForeignKeyDefinition[] = [];
  readonly #uniques: string[][] = [];

  /** Composite unique index, e.g. `unique(["name", "scope"])`. */
  unique(columns: readonly string[]): this {
    this.#uniques.push([...columns]);
    return this;
  }

  addForeign(foreign: ForeignKeyDefinition): void {
    this.foreigns.push(foreign);
  }

  #add(name: string, type: string, options?: { unsigned?: boolean; autoIncrement?: boolean }): ColumnDefinition {
    const column = new ColumnDefinition(name, type, this, options);
    this.columns.push(column);
    return column;
  }

  /** `id`: auto-incrementing unsigned bigint primary key. */
  id(): ColumnDefinition {
    return this.#add("id", "bigint", { unsigned: true, autoIncrement: true });
  }
  increments(name: string): ColumnDefinition {
    return this.#add(name, "int", { unsigned: true, autoIncrement: true });
  }
  string(name: string, length = 255): ColumnDefinition {
    return this.#add(name, `varchar(${length})`);
  }
  text(name: string): ColumnDefinition {
    return this.#add(name, "text");
  }
  integer(name: string): ColumnDefinition {
    return this.#add(name, "int");
  }
  bigInteger(name: string): ColumnDefinition {
    return this.#add(name, "bigint");
  }
  boolean(name: string): ColumnDefinition {
    return this.#add(name, "tinyint(1)");
  }
  /** `unsigned bigint`, to hold another table's id; chain `.constrained()` to add the foreign key. */
  foreignId(name: string): ColumnDefinition {
    return this.#add(name, "bigint", { unsigned: true });
  }
  timestamp(name: string): ColumnDefinition {
    const precision = TIME_PRECISION();
    return this.#add(name, precision > 0 ? `datetime(${precision})` : "datetime");
  }
  /** Nullable `created_at` and `updated_at`. */
  timestamps(): void {
    this.timestamp("created_at").nullable();
    this.timestamp("updated_at").nullable();
  }

  compileCreate(table: string): string {
    const parts = this.columns.map((column) => column.compile());
    for (const column of this.columns) {
      if (column.isUnique) parts.push(`unique (${quote(column.name)})`);
    }
    for (const columns of this.#uniques) {
      const name = `${table}_${columns.join("_")}_unique`.toLowerCase().replace(/[.-]/g, "_");
      parts.push(`unique key ${quote(name)} (${columns.map(quote).join(", ")})`);
    }
    for (const foreign of this.foreigns) parts.push(foreign.compile(table));
    return `create table ${quote(table)} (${parts.join(", ")})`;
  }
}

export class Schema {
  private readonly database: Database;

  constructor(database: Database) {
    this.database = database;
  }

  async create(table: string, define: (table: Blueprint) => void): Promise<void> {
    const blueprint = new Blueprint();
    define(blueprint);
    await this.database.execute(blueprint.compileCreate(table));
  }

  async drop(table: string): Promise<void> {
    await this.database.execute(`drop table ${quote(table)}`);
  }

  async dropIfExists(table: string): Promise<void> {
    await this.database.execute(`drop table if exists ${quote(table)}`);
  }

  async hasTable(table: string): Promise<boolean> {
    const rows = await this.database.query(
      "select count(*) as aggregate from information_schema.tables where table_schema = database() and table_name = ?",
      [table],
    );
    return Number(rows[0]?.aggregate ?? 0) > 0;
  }
}
