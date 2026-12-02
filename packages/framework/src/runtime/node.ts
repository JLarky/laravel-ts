import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

export async function serveNode(
  handle: (request: Request) => Promise<Response>,
  host: string,
  port: number,
): Promise<number> {
  const server = createServer((incoming, outgoing) => {
    void respond(incoming, outgoing, handle);
  });
  const listening = once(server, "listening");
  server.listen(port, host);
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP server has no TCP address");
  return address.port;
}

async function respond(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  handle: (request: Request) => Promise<Response>,
): Promise<void> {
  const controller = new AbortController();
  outgoing.once("close", () => {
    if (!outgoing.writableFinished) controller.abort();
  });

  try {
    const headers = new Headers();
    for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
      headers.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
    }
    const origin = new URL(`http://${incoming.headers.host ?? "localhost"}`);
    // Set the path on this origin so a target starting with // retains the original host.
    const target = incoming.url ?? "/";
    const query = target.indexOf("?");
    origin.pathname = query === -1 ? target : target.slice(0, query);
    if (query !== -1) origin.search = target.slice(query);
    const method = incoming.method ?? "GET";
    const hasBody = method !== "GET" && method !== "HEAD"
      && (headers.has("transfer-encoding") || Number(headers.get("content-length")) > 0);
    const init = {
      method,
      headers,
      signal: controller.signal,
      body: hasBody ? Readable.toWeb(incoming) as ReadableStream<Uint8Array> : null,
      duplex: "half",
    };
    const response = await handle(new Request(origin, init));

    outgoing.statusCode = response.status;
    for (const [name, value] of response.headers) {
      if (name !== "set-cookie") outgoing.setHeader(name, value);
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length) outgoing.setHeader("set-cookie", cookies);
    if (response.body) {
      await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), outgoing);
    } else {
      outgoing.end();
    }
  } catch (error) {
    if (outgoing.headersSent) {
      outgoing.destroy(error as Error);
    } else {
      outgoing.writeHead(500);
      outgoing.end();
    }
  }
}
