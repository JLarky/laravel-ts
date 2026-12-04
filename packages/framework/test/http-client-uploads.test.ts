/**
 * Port of `laravel-rust-0.1.4/tests/http_client_uploads.rs`.
 */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import * as client from "../src/client/index.ts";
import { Attachment } from "../src/client/index.ts";
import { appWithClient, scope, testConfig } from "./http-client-app.ts";

async function readRaw(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function parseMultipart(body: Buffer, contentType: string): {
  fields: Record<string, string>;
  files: { name: string; file_name: string; content_type: string | null; contents: string }[];
} {
  const boundary = contentType.match(/boundary=([^;]+)/i)?.[1]?.trim();
  assert.ok(boundary);
  const fields: Record<string, string> = {};
  const files: { name: string; file_name: string; content_type: string | null; contents: string }[] = [];
  const parts = body.toString("binary").split(`--${boundary}`);
  for (const part of parts) {
    if (!part || part === "--\r\n" || part === "--") continue;
    const [rawHeaders, ...rest] = part.split("\r\n\r\n");
    const payload = rest.join("\r\n\r\n").replace(/\r\n$/, "");
    const disposition = rawHeaders!.match(/content-disposition:[^\r\n]+/i)?.[0] ?? "";
    const name = disposition.match(/name="([^"]+)"/)?.[1];
  const fileName = disposition.match(/filename="([^"]+)"/)?.[1];
    const partType = rawHeaders!.match(/content-type:\s*([^\r\n]+)/i)?.[1] ?? null;
    if (!name) continue;
    if (fileName) {
      files.push({ name, file_name: fileName, content_type: partType, contents: payload });
    } else {
      fields[name] = payload;
    }
  }
  return { fields, files };
}

async function uploadServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const flaky = { count: 0 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/upload" && req.method === "POST") {
      const raw = await readRaw(req);
      const body = parseMultipart(raw, req.headers["content-type"] ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    if (url.pathname === "/flaky" && req.method === "POST") {
      if (flaky.count++ === 0) {
        res.writeHead(503);
        res.end();
        return;
      }
      const raw = await readRaw(req);
      const body = parseMultipart(raw, req.headers["content-type"] ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    if (url.pathname === "/raw" && req.method === "PUT") {
      const raw = await readRaw(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        content_type: req.headers["content-type"] ?? null,
        content_length: req.headers["content-length"] ?? null,
        body: raw.toString("utf8"),
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((res, rej) => server.close((e) => (e ? rej(e) : res()))),
  };
}

test("attachments are sent as multipart with fields", async () => {
  const srv = await uploadServer();
  const dir = await mkdtemp(join(tmpdir(), "http-uploads-"));
  await writeFile(join(dir, "report.pdf"), "%PDF report");
  const app = appWithClient({ ...testConfig, basePath: dir });
  try {
    await scope(app, async () => {
      const received = (await client.post(`${srv.url}/upload`)
        .attach("photo", Attachment.fromData("png bytes", "taylor.png"))
        .attach("report", Attachment.fromPath(join(dir, "report.pdf")).named("q3.pdf"))
        .attach("blob", Attachment.fromData("webp bytes", "blob").mime("image/webp"))
        .form([["caption", "At Laracon"]])
        .ensureSuccessful())
        .json<{ fields: Record<string, string>; files: { file_name: string; contents: string; content_type: string | null }[] }>();

      assert.deepEqual(received.fields, { caption: "At Laracon" });
      assert.equal(received.files.length, 3);
      assert.equal(received.files[0]!.contents, "png bytes");
      assert.equal(received.files[1]!.file_name, "q3.pdf");
      assert.equal(received.files[2]!.content_type, "image/webp");
    });
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("retries send attached files again", async () => {
  const srv = await uploadServer();
  const dir = await mkdtemp(join(tmpdir(), "http-upload-retries-"));
  await writeFile(join(dir, "data.csv"), "a,b\n1,2\n");
  const app = appWithClient({ ...testConfig, basePath: dir });
  try {
    await scope(app, async () => {
      const received = (await client.post(`${srv.url}/flaky`)
        .attach("data", Attachment.fromPath(join(dir, "data.csv")))
        .retry(2, 0))
        .json<{ files: { contents: string; content_type: string | null }[] }>();
      assert.equal(received.files[0]!.contents, "a,b\n1,2\n");
      assert.equal(received.files[0]!.content_type, "text/csv");
    });
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("files are sent as raw bodies with length", async () => {
  const srv = await uploadServer();
  const dir = await mkdtemp(join(tmpdir(), "http-raw-body-"));
  await writeFile(join(dir, "backup.zip"), "zip contents");
  const app = appWithClient({ ...testConfig, basePath: dir });
  try {
    await scope(app, async () => {
      const received = (await client.put(`${srv.url}/raw`)
        .bodyFile(join(dir, "backup.zip"), "application/zip"))
        .json<{ content_type: string; content_length: string; body: string }>();
      assert.equal(received.content_type, "application/zip");
      assert.equal(received.content_length, "12");
      assert.equal(received.body, "zip contents");
    });
  } finally {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("unreadable files and invalid attachments fail as invalid", async () => {
  const app = appWithClient();
  await scope(app, async () => {
    client.fake();
    const missing = await client.post("https://example.com")
      .attach("report", Attachment.fromPath("/missing/q3.pdf"))
      .send()
      .catch((e) => e);
    assert.match(String(missing), /can't be read/);

    const badName = await client.post("https://example.com")
      .attach("photo", Attachment.fromData("<svg/>", "a.png\r\nContent-Type: text/html"))
      .send()
      .catch((e) => e);
    assert.match(String(badName), /file name of the `photo` attachment/);

    const jsonAttach = await client.post("https://example.com")
      .json({ a: 1 })
      .attach("photo", Attachment.fromData("png", "a.png"))
      .send()
      .catch((e) => e);
    assert.match(String(jsonAttach), /can't be attached to a JSON or raw body/);
  });
});