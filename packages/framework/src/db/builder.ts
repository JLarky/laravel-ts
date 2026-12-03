import { defaultConnection } from "./manager.ts";
import type { ExecResult, Row, Value } from "./driver.ts";
import type { Model, ModelClass } from "./model.ts";
import type { Relation } from "./relation.ts";
import { Paginator, pageFromRequest, MAX_ROWS } from "./pagination.ts";

const IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** Quote a column/table name (`table.column` and `*` allowed) with backticks. */
export function quote(name: string): string {
  return name
    .split(".")
    .map((part) => {
      if (part === "*") return part;
      if (!IDENT.test(part)) throw new Error(`invalid SQL identifier \`${name}\``);
      return "`" + part + "`";
    })
    .join(".");
}

const OPERATORS = new Set(["=", "!=", "<>", "<", "<=", ">", ">=", "like", "not like"]);

export class Builder<T = Row> {
  readonly #table: string;
  readonly #model?: ModelClass;
  #wheres: { sql: string; params: Value[] }[] = [];
  #orders: string[] = [];
  #limit?: number;
  #offset?: number;
  #relations: Relation[] = [];

  constructor(table: string, model?: ModelClass) {
    this.#table = table;
    this.#model = model;
  }

  #clone(): Builder<T> {
    const copy = new Builder<T>(this.#table, this.#model);
    copy.#wheres = [...this.#wheres];
    copy.#orders = [...this.#orders];
    copy.#limit = this.#limit;
    copy.#offset = this.#offset;
    copy.#relations = [...this.#relations];
    return copy;
  }

  where(column: string, value: Value): this;
  where(column: string, operator: string, value: Value): this;
  where(column: string, a: Value, b?: Value): this {
    const [operator, value] = b === undefined && arguments.length < 3 ? ["=", a] : [String(a).toLowerCase(), b!];
    if (!OPERATORS.has(operator)) throw new Error(`unsupported operator \`${operator}\``);
    if (value === null) {
      if (operator === "=") this.#wheres.push({ sql: `${quote(column)} IS NULL`, params: [] });
      else if (operator === "!=" || operator === "<>") this.#wheres.push({ sql: `${quote(column)} IS NOT NULL`, params: [] });
      else throw new Error(`can't compare \`${column}\` with NULL using \`${operator}\``);
    } else {
      this.#wheres.push({ sql: `${quote(column)} ${operator.toUpperCase()} ?`, params: [value] });
    }
    return this;
  }

  whereIn(column: string, values: readonly Value[]): this {
    if (values.length === 0) this.#wheres.push({ sql: "0 = 1", params: [] });
    else this.#wheres.push({ sql: `${quote(column)} IN (${values.map(() => "?").join(", ")})`, params: [...values] });
    return this;
  }

  orderBy(column: string, direction: "asc" | "desc" = "asc"): this {
    const dir = direction.toLowerCase();
    if (dir !== "asc" && dir !== "desc") throw new Error(`invalid order direction \`${direction}\``);
    this.#orders.push(`${quote(column)} ${dir.toUpperCase()}`);
    return this;
  }

  limit(count: number | undefined): this {
    this.#limit = count;
    return this;
  }

  offset(count: number | undefined): this {
    this.#offset = count;
    return this;
  }

  /** Eager load relations (`Chirp.author`) with one batched query per relation. Models only. */
  with(...relations: Relation[]): this {
    if (!this.#model) throw new Error("`with` needs a model query");
    this.#relations.push(...relations);
    return this;
  }

  #where(): { sql: string; params: Value[] } {
    if (this.#wheres.length === 0) return { sql: "", params: [] };
    return {
      sql: " WHERE " + this.#wheres.map((w) => w.sql).join(" AND "),
      params: this.#wheres.flatMap((w) => w.params),
    };
  }

  #select(): { sql: string; params: Value[] } {
    const where = this.#where();
    let sql = `SELECT * FROM ${quote(this.#table)}${where.sql}`;
    if (this.#orders.length) sql += " ORDER BY " + this.#orders.join(", ");
    if (this.#limit !== undefined) sql += ` LIMIT ${Math.trunc(this.#limit)}`;
    if (this.#offset !== undefined) {
      if (this.#limit === undefined) sql += ` LIMIT ${MAX_ROWS}`;
      sql += ` OFFSET ${Math.trunc(this.#offset)}`;
    }
    return { sql, params: where.params };
  }

  async get(): Promise<T[]> {
    const { sql, params } = this.#select();
    // `Builder::execution` (`execute.rs:1080`): the default connection, resolved when the query runs.
    const db = defaultConnection();
    const rows = await db.query(sql, params);
    if (!this.#model) return rows as T[];
    const model = this.#model;
    // The query's rows carry the connection they were read from, as Rust's `RowReader` does
    // (`query.rs::row_reader`, one connection name per query, cloned into every model).
    const connection = db.name;
    const models = rows.map((row) => model.hydrate(row, connection));
    for (const relation of this.#relations) await relation.eagerLoad(model, models);
    return models as T[];
  }

  async first(): Promise<T | null> {
    const rows = await this.#clone().limit(1).get();
    return rows[0] ?? null;
  }

  /** The model/row whose primary key (`id`) is `id`, or null. */
  find(id: Value): Promise<T | null> {
    return this.#clone().where(this.#model?.primaryKey ?? "id", id).first();
  }

  async count(): Promise<number> {
    const where = this.#where();
    const db = defaultConnection();
    const rows = await db.query(`SELECT COUNT(*) AS aggregate FROM ${quote(this.#table)}${where.sql}`, where.params);
    return Number(rows[0]?.aggregate ?? 0);
  }

  /**
   * One page of `perPage` rows plus the total, as Laravel Rust's `paginate`: counts the matching rows,
   * fetches the page named by the current request's `?page=` (1 outside a request) and builds the
   * links from the current request URL. Order the query so each row is on exactly one page.
   */
  async paginate(perPage: number): Promise<Paginator<T>> {
    const page = pageFromRequest(perPage);
    const total = await this.#clone().limit(undefined).offset(undefined).count();
    let items: T[] = [];
    if (page.offset < total) {
      items = await this.#clone().offset(page.offset).limit(page.perPage).get();
    }
    return new Paginator<T>(items, total, page);
  }

  /** `INSERT` one row or many (all rows take the columns of the first). */
  async insert(values: Record<string, Value> | Record<string, Value>[]): Promise<ExecResult> {
    const rows = Array.isArray(values) ? values : [values];
    if (rows.length === 0) return { affectedRows: 0, insertId: 0 };
    const columns = Object.keys(rows[0]!);
    const placeholders = `(${columns.map(() => "?").join(", ")})`;
    const sql = `INSERT INTO ${quote(this.#table)} (${columns.map(quote).join(", ")}) VALUES ${rows.map(() => placeholders).join(", ")}`;
    const params = rows.flatMap((row) => columns.map((column) => (row[column] ?? null) as Value));
    return defaultConnection().execute(sql, params);
  }
}

export type { Model };
