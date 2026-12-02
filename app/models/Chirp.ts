import { Model, belongsTo, type Timestamp } from "@laravel-ts/framework/db";
import { Author } from "./Author.ts";

export class Chirp extends Model {
  static override table = "chirps";
  declare id: number;
  declare text: string;
  declare author_id: number;
  declare created_at: Timestamp | null;
  declare updated_at: Timestamp | null;

  static author = belongsTo(() => Author); // relation key: "author"
}
