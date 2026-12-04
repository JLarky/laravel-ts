/** `disk.rs` shared types. */

export interface Metadata {
  size: number;
  contentType?: string;
  lastModified?: Date;
}

export type ByteStream = AsyncGenerator<Uint8Array, void, unknown>;

export interface ReadFile {
  metadata: Metadata;
  stream: ByteStream;
}

export async function* streamFromAsyncIterable(
  source: AsyncIterable<Uint8Array>,
): ByteStream {
  for await (const chunk of source) yield chunk;
}

export async function collectStream(
  stream: AsyncIterable<Uint8Array>,
  limit?: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (limit !== undefined && size > limit) throw new Error("too large");
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function* sliceStream(
  stream: AsyncIterable<Uint8Array>,
  skip: number,
  remaining: number,
): ByteStream {
  let skipped = skip;
  let left = remaining;
  for await (const bytes of stream) {
    if (left <= 0) return;
    if (skipped >= bytes.byteLength) {
      skipped -= bytes.byteLength;
      continue;
    }
    const start = skipped;
    const length = Math.min(left, bytes.byteLength - start);
    yield bytes.subarray(start, start + length);
    skipped = 0;
    left -= length;
  }
  if (left > 0) throw new Error("stored file ended before its declared length");
}

export type Contents = Uint8Array | string | readonly number[];
export function toBytes(contents: Contents): Uint8Array {
  if (contents instanceof Uint8Array) return contents;
  if (typeof contents === "string") return new TextEncoder().encode(contents);
  return new Uint8Array(contents);
}