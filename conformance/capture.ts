import { Buffer } from "node:buffer";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

interface CaseSpec {
  slug: string;
  method: string;
  path: string;
}

interface CapturedFixture {
  name: string;
  origin: string;
  request: {
    method: string;
    path: string;
    headers: Record<string, string>;
  };
  response: {
    status: number;
    headers: Array<[string, string]>;
    bodyByteLength: number;
    body: string;
    bodyBase64: string;
  };
}

const CASES: CaseSpec[] = [
  { slug: "get-up", method: "GET", path: "/up" },
  { slug: "get-api-v1-chirps", method: "GET", path: "/api/v1/chirps" },
  { slug: "get-api-v1-chirps-page-2", method: "GET", path: "/api/v1/chirps?page=2" },
  { slug: "get-api-v1-chirps-page-4", method: "GET", path: "/api/v1/chirps?page=4" },
  { slug: "get-api-v1-chirps-page-5", method: "GET", path: "/api/v1/chirps?page=5" },
  { slug: "get-api-v1-chirps-page-0", method: "GET", path: "/api/v1/chirps?page=0" },
  { slug: "get-api-v1-chirps-page-abc", method: "GET", path: "/api/v1/chirps?page=abc" },
  { slug: "get-api-v1-chirps-1", method: "GET", path: "/api/v1/chirps/1" },
  { slug: "get-api-v1-chirps-200", method: "GET", path: "/api/v1/chirps/200" },
  { slug: "get-api-v1-chirps-201", method: "GET", path: "/api/v1/chirps/201" },
  { slug: "get-api-v1-chirps-abc", method: "GET", path: "/api/v1/chirps/abc" },
  { slug: "get-nope", method: "GET", path: "/nope" },
  { slug: "post-api-v1-chirps", method: "POST", path: "/api/v1/chirps" },
];

function sendRequest(
  origin: URL,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Array<[string, string]>; bodyBytes: Uint8Array }> {
  return new Promise((resolve, reject) => {
    const client = origin.protocol === "https:" ? https : http;
    const reqHeaders: Record<string, string> = { ...headers };
    if (method === "POST" && !("Content-Length" in reqHeaders)) {
      reqHeaders["Content-Length"] = "0";
    }
    const req = client.request(
      {
        protocol: origin.protocol,
        hostname: origin.hostname,
        port: origin.port || (origin.protocol === "https:" ? 443 : 80),
        method,
        path: reqPath,
        headers: reqHeaders,
      },
      (res) => {
        const chunks: Uint8Array[] = [];
        res.on("data", (chunk: Uint8Array) => {
          chunks.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        });
        res.on("end", () => {
          const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
          const bodyBytes = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            bodyBytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          const rawHeaders: Array<[string, string]> = [];
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            rawHeaders.push([res.rawHeaders[i].toLowerCase(), res.rawHeaders[i + 1]]);
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: rawHeaders,
            bodyBytes,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

async function main(): Promise<void> {
  const baseUrlArg = process.argv[2] ?? process.env.BASE_URL;
  if (!baseUrlArg) {
    console.error("Usage: capture.ts <BASE_URL> [OUT_DIR]");
    process.exit(1);
  }
  const baseUrl = new URL(baseUrlArg);
  const origin = baseUrl.origin;

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const outDir = process.argv[3]
    ? path.resolve(process.argv[3])
    : path.join(scriptDir, "fixtures");

  fs.mkdirSync(outDir, { recursive: true });

  const decoder = new TextDecoder("utf-8", { fatal: false });
  let count = 0;

  for (const spec of CASES) {
    const variants: Array<{ suffix: string; headers: Record<string, string> }> = [
      { suffix: "no-accept", headers: {} },
      { suffix: "accept-json", headers: { Accept: "application/json" } },
    ];

    for (const variant of variants) {
      const name = `${spec.slug}.${variant.suffix}`;
      const res = await sendRequest(baseUrl, spec.method, spec.path, variant.headers);
      const fixture: CapturedFixture = {
        name,
        origin,
        request: {
          method: spec.method,
          path: spec.path,
          headers: variant.headers,
        },
        response: {
          status: res.status,
          headers: res.headers,
          bodyByteLength: res.bodyBytes.byteLength,
          body: decoder.decode(res.bodyBytes),
          bodyBase64: bytesToBase64(res.bodyBytes),
        },
      };

      const filePath = path.join(outDir, `${name}.json`);
      fs.writeFileSync(filePath, `${JSON.stringify(fixture, null, 2)}\n`, "utf-8");
      count += 1;
      console.log(
        `captured ${name}.json -> ${res.status} (${res.bodyBytes.byteLength} bytes, ${res.headers.length} headers)`,
      );
    }
  }

  console.log(`Done: captured ${count} fixtures into ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
