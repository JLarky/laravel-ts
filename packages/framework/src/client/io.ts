/** Read a file for outgoing request bodies (Node, Bun, Deno tests and CLI). */
export async function readFileBytes(absolutePath: string): Promise<Uint8Array> {
  const g = globalThis as { Bun?: { file: (p: string) => { arrayBuffer: () => Promise<ArrayBuffer> } }; Deno?: { readFile: (p: string) => Promise<Uint8Array> } };
  if (g.Bun) {
    return new Uint8Array(await g.Bun.file(absolutePath).arrayBuffer());
  }
  if (g.Deno) {
    return await g.Deno.readFile(absolutePath);
  }
  const { readFile } = await import("node:fs/promises");
  return new Uint8Array(await readFile(absolutePath));
}