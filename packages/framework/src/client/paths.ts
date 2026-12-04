export function joinPath(base: string, relative: string): string {
  return `${base.replace(/\/$/, "")}/${relative.replace(/^\//, "")}`;
}