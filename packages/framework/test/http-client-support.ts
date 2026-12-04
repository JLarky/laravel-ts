import { createServer, type IncomingMessage } from "node:http";

export type EchoBody = {
  method: string;
  path: string;
  query: string | null;
  content_type: string | null;
  content_length: string | null;
  accept: string | null;
  authorization: string | null;
  user_agent: string | null;
  tenant: string | null;
  body: string;
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export interface EchoServer {
  url: string;
  hits: { flaky: number; limited: number; ready: number; unavailable: number };
  close(): Promise<void>;
}

export async function startEchoServer(): Promise<EchoServer> {
  const hits = { flaky: 0, limited: 0, ready: 0, unavailable: 0 };
  let trickleTimers: ReturnType<typeof setTimeout>[] = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;

    if (path === "/slow") {
      trickleTimers.push(setTimeout(() => {
        res.writeHead(200);
        res.end("slow");
      }, 5000));
      return;
    }
    if (path === "/not-modified") {
      res.writeHead(304);
      res.end();
      return;
    }
    if (path === "/trickle") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("one\n");
      trickleTimers.push(setTimeout(() => res.write("two\n"), 250));
      trickleTimers.push(setTimeout(() => res.end("three\n"), 500));
      return;
    }
    if (path === "/stalls") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first\n");
      return;
    }
    if (path === "/sleepy") {
      trickleTimers.push(setTimeout(() => {
        res.writeHead(200);
        res.end("awake");
      }, 300));
      return;
    }
    if (path === "/flaky") {
      hits.flaky += 1;
      if (hits.flaky < 3) {
        res.writeHead(503);
        res.end("try again");
        return;
      }
      res.writeHead(200);
      res.end("finally");
      return;
    }
    if (path === "/missing") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Not found" }));
      return;
    }
    if (path === "/redirect") {
      res.writeHead(307, { location: "/destination" });
      res.end();
      return;
    }
    if (path === "/destination") {
      res.writeHead(200);
      res.end("arrived");
      return;
    }
    if (path === "/limited") {
      if (hits.limited === 0) {
        hits.limited += 1;
        res.writeHead(429, { "retry-after": "1" });
        res.end("limited");
        return;
      }
      res.writeHead(200);
      res.end("done");
      return;
    }
    if (path === "/ready") {
      if (hits.ready === 0) {
        hits.ready += 1;
        res.writeHead(503, { "retry-after": "0" });
        res.end("wait");
        return;
      }
      res.writeHead(200);
      res.end("done");
      return;
    }
    if (path === "/unavailable") {
      hits.unavailable += 1;
      res.writeHead(503);
      res.end("nope");
      return;
    }

    const body = await readBody(req);
    const echo: EchoBody = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: url.search ? url.search.slice(1) : null,
      content_type: req.headers["content-type"] ?? null,
      content_length: req.headers["content-length"] ?? null,
      accept: req.headers.accept ?? null,
      authorization: req.headers.authorization ?? null,
      user_agent: req.headers["user-agent"] ?? null,
      tenant: (req.headers["x-tenant"] as string | undefined) ?? null,
      body,
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(echo));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise((resolve, reject) => {
      for (const timer of trickleTimers) clearTimeout(timer);
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

export async function withServer<T>(fn: (url: string, hits: EchoServer["hits"]) => Promise<T>): Promise<T> {
  const server = await startEchoServer();
  try {
    return await fn(server.url, server.hits);
  } finally {
    await server.close();
  }
}