/** Rough stand-in for `mime_guess::from_path` on local reads. */

const BY_EXT: Record<string, string> = {
  txt: "text/plain",
  json: "application/json",
  html: "text/html",
  csv: "text/csv",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
};

export function mimeFromPath(path: string): string | undefined {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return BY_EXT[base.slice(dot + 1).toLowerCase()];
}