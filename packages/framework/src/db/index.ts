// Temporary contract for the chirper app. W2 supplies the implementation.
export type Timestamp = string;

export function belongsTo<T extends typeof Model>(model: () => T): () => T {
  return model;
}

interface Query {
  with(relation: unknown): Query;
  orderBy(column: string, direction: "asc" | "desc"): Query;
  paginate(perPage: number): Promise<unknown>;
}

export class Model {
  static table: string;

  static async resolveRouteBinding(_value: string): Promise<Model | null> {
    throw unavailable();
  }

  static query(): Query {
    throw unavailable();
  }

  async load(_relation: unknown): Promise<void> {
    throw unavailable();
  }
}

// These placeholders keep the foundation wired to the DB package's public entry point.
export function configFromEnv(_env: Readonly<Record<string, string>>): object {
  return {};
}

export function detectDriver(_env: Readonly<Record<string, string>>): "mysql2" {
  return "mysql2";
}

export const db = {
  configure(_config: object): void {},
  async close(): Promise<void> {},
};

export function setRequestContextResolver(
  _resolve: () => { origin: string; path: string; query: string } | undefined,
): void {}

export async function runMigrations(_migrations: unknown, _options: unknown): Promise<void> {
  throw unavailable();
}

function unavailable(): Error {
  return new Error("The database implementation is unavailable on w1-http.");
}
