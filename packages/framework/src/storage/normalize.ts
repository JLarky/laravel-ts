/** `disk.rs:978` `normalize` */

import { invalidPath } from "./error.ts";

export const TEMPORARY_PREFIX = ".laravel-storage-";

export function normalize(path: string, allowEmpty: boolean): string {
  if (path.startsWith("/") || path.includes("\\") || [...path].some((c) => c.charCodeAt(0) < 32)) {
    throw invalidPath(path, "storage paths must be relative and contain no control characters or backslashes");
  }
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part.startsWith(TEMPORARY_PREFIX)) {
      throw invalidPath(path, `the \`${TEMPORARY_PREFIX}\` prefix is reserved for unpublished writes`);
    }
    if (part === "" || part === ".") continue;
    if (part === "..") throw invalidPath(path, "parent traversal is forbidden");
    parts.push(part);
  }
  if (parts.length === 0 && !allowEmpty) throw invalidPath(path, "an object path is required");
  return parts.join("/");
}