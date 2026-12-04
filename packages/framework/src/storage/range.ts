/** `web.rs:461` `byte_range` */

export function byteRange(value: string, size: number): { start: number; length: number } | null | undefined {
  if (!value.startsWith("bytes=") || value.includes(",")) return null;
  const rest = value.slice("bytes=".length);
  const dash = rest.indexOf("-");
  if (dash === -1) return null;
  if (size === 0) return undefined;
  const startPart = rest.slice(0, dash);
  const endPart = rest.slice(dash + 1);
  if (startPart === "") {
    const length = Number(endPart);
    if (!Number.isFinite(length) || length <= 0) return undefined;
    const len = Math.min(length, size);
    return { start: size - len, length: len };
  }
  const start = Number(startPart);
  const end = endPart === "" ? size - 1 : Math.min(Number(endPart), size - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) return undefined;
  return { start, length: end - start + 1 };
}