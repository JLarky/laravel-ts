/** `str/text.rs:185` wildcard matching for fake URL patterns. */
export function resembles(value: string, pattern: string): boolean {
  const p = new TextEncoder().encode(pattern);
  const v = new TextEncoder().encode(value);
  let pi = 0;
  let vi = 0;
  let star: [number, number] | undefined;
  while (vi < v.length) {
    if (pi < p.length && p[pi] === 42) {
      star = [pi, vi];
      pi += 1;
    } else if (pi < p.length && p[pi] === v[vi]) {
      pi += 1;
      vi += 1;
    } else if (star) {
      pi = star[0] + 1;
      vi = star[1] + 1;
      star = [star[0], star[1] + 1];
    } else {
      return false;
    }
  }
  return p.slice(pi).every((c) => c === 42);
}

/** `fake.rs:529` prefix `*` and trailing-slash alias. */
export function patternMatches(pattern: string, url: string): boolean {
  const normalized = pattern.startsWith("*") ? pattern : `*${pattern}`;
  if (resembles(url, normalized)) return true;
  if (url.endsWith("/")) return resembles(url.slice(0, -1), normalized);
  return false;
}