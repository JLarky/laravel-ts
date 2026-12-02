import { Model, type Timestamp } from "@laravel-ts/framework/db";

export class Author extends Model {
  static override table = "authors";
  declare id: number;
  declare username: string;
  declare created_at: Timestamp | null;
  declare updated_at: Timestamp | null;
}
