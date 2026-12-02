interface ServeOptions {
  hostname: string;
  port: number;
}

type Handler = (request: Request) => Promise<Response>;

interface NativeRuntimes {
  Bun?: {
    serve(options: ServeOptions & { fetch: Handler; idleTimeout: number }): { port: number };
  };
  Deno?: {
    serve(options: ServeOptions & { onListen: () => void }, handler: Handler): { addr: { port: number } };
  };
}

export async function serve(handle: Handler, hostname: string, port: number): Promise<void> {
  const { Bun, Deno } = globalThis as NativeRuntimes;
  let boundPort: number;
  if (Bun) {
    boundPort = Bun.serve({ hostname, port, fetch: handle, idleTimeout: 0 }).port;
  } else if (Deno) {
    boundPort = Deno.serve({ hostname, port, onListen: () => {} }, handle).addr.port;
  } else {
    const { serveNode } = await import("./node.ts");
    boundPort = await serveNode(handle, hostname, port);
  }
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  console.log(`Listening on http://${host}:${boundPort}`);
}
