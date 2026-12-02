import { Buffer } from "node:buffer";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

interface Fixture {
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

interface VolatileConfig {
  headers: string[];
}

interface HttpResult {
  status: number;
  headers: Array<[string, string]>;
  bodyBytes: Uint8Array;
}

interface CaseOutcome {
  fixture: Fixture;
  actualStatus: number;
  passed: boolean;
  diffs: string[];
}

const ORIGIN_PLACEHOLDER = new TextEncoder().encode("__ORIGIN__");
const ESCAPED_ORIGIN_PLACEHOLDER = new TextEncoder().encode("__ESCAPED_ORIGIN__");

function escapeJsonSlashes(value: string): string {
  return value.replaceAll("/", "\\/");
}

function containsBytes(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.byteLength === 0 || haystack.byteLength < needle.byteLength) {
    return false;
  }
  outer: for (let i = 0; i <= haystack.byteLength - needle.byteLength; i += 1) {
    for (let j = 0; j < needle.byteLength; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        continue outer;
      }
    }
    return true;
  }
  return false;
}

function parseArgs(argv: string[]): {
  baseUrl: string | undefined;
  fixturesDir: string;
  volatilePath: string;
} {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  let baseUrl: string | undefined = process.env.BASE_URL;
  let fixturesDir = path.join(scriptDir, "fixtures");
  let volatilePath = path.join(scriptDir, "volatile.json");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--fixtures" && argv[i + 1]) {
      fixturesDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--volatile" && argv[i + 1]) {
      volatilePath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "Usage: run.ts [BASE_URL] [--fixtures <dir>] [--volatile <file>]",
          "",
          "BASE_URL can also be provided via the BASE_URL environment variable.",
          "Runnable with node, bun, or deno (with --allow-net --allow-read --allow-env).",
        ].join("\n"),
      );
      process.exit(0);
    } else if (!arg.startsWith("-")) {
      baseUrl = arg;
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exit(2);
    }
  }

  return { baseUrl, fixturesDir, volatilePath };
}

function sendRequest(
  origin: URL,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
): Promise<HttpResult> {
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

function base64ToBytes(b64: string): Uint8Array {
  const buf = Buffer.from(b64, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function replaceBytes(
  haystack: Uint8Array,
  needle: Uint8Array,
  replacement: Uint8Array,
): Uint8Array {
  if (needle.byteLength === 0 || haystack.byteLength < needle.byteLength) {
    return haystack;
  }

  const positions: number[] = [];
  outer: for (let i = 0; i <= haystack.byteLength - needle.byteLength; i += 1) {
    for (let j = 0; j < needle.byteLength; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        continue outer;
      }
    }
    positions.push(i);
    i += needle.byteLength - 1;
  }

  if (positions.length === 0) {
    return haystack;
  }

  const outLen =
    haystack.byteLength + positions.length * (replacement.byteLength - needle.byteLength);
  const out = new Uint8Array(outLen);
  let readPos = 0;
  let writePos = 0;

  for (const pos of positions) {
    if (pos > readPos) {
      out.set(haystack.subarray(readPos, pos), writePos);
      writePos += pos - readPos;
    }
    out.set(replacement, writePos);
    writePos += replacement.byteLength;
    readPos = pos + needle.byteLength;
  }

  if (readPos < haystack.byteLength) {
    out.set(haystack.subarray(readPos), writePos);
  }

  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function firstDiffOffset(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < minLen; i += 1) {
    if (a[i] !== b[i]) return i;
  }
  return minLen;
}

function groupHeaders(
  headers: Array<[string, string]>,
  volatile: Set<string>,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [rawName, value] of headers) {
    const name = rawName.toLowerCase();
    if (volatile.has(name)) continue;
    const list = map.get(name);
    if (list) {
      list.push(value);
    } else {
      map.set(name, [value]);
    }
  }
  return map;
}

function diffHeaders(
  expectedRaw: Array<[string, string]>,
  actualRaw: Array<[string, string]>,
  volatile: Set<string>,
): string[] {
  const diffs: string[] = [];
  const expected = groupHeaders(expectedRaw, volatile);
  const actual = groupHeaders(actualRaw, volatile);

  const allKeys = Array.from(new Set([...expected.keys(), ...actual.keys()])).sort();
  for (const key of allKeys) {
    const expVals = expected.get(key);
    const actVals = actual.get(key);
    if (!expVals && actVals) {
      diffs.push(`header +${key}: ${JSON.stringify(actVals)}`);
    } else if (expVals && !actVals) {
      diffs.push(`header -${key}: expected ${JSON.stringify(expVals)}`);
    } else if (expVals && actVals) {
      if (
        expVals.length !== actVals.length ||
        expVals.some((v, idx) => v !== actVals[idx])
      ) {
        diffs.push(
          `header ~${key}: expected ${JSON.stringify(expVals)}, got ${JSON.stringify(actVals)}`,
        );
      }
    }
  }
  return diffs;
}

function snippetAround(bytes: Uint8Array, offset: number): string {
  const start = Math.max(0, offset - 40);
  const end = Math.min(bytes.byteLength, offset + 80);
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(start, end));
  return JSON.stringify(text);
}

function pad(str: string, width: number): string {
  return str.length >= width ? str : str + " ".repeat(width - str.length);
}

async function main(): Promise<void> {
  const { baseUrl: baseUrlStr, fixturesDir, volatilePath } = parseArgs(process.argv.slice(2));
  if (!baseUrlStr) {
    console.error("Error: BASE_URL is required (pass as CLI argument or BASE_URL env var).");
    process.exit(2);
  }

  let baseUrl: URL;
  try {
    baseUrl = new URL(baseUrlStr);
  } catch {
    console.error(`Error: invalid BASE_URL: ${baseUrlStr}`);
    process.exit(2);
  }

  const targetOrigin = baseUrl.origin;
  const targetOriginBytes = new TextEncoder().encode(targetOrigin);

  const volatileConfig = JSON.parse(fs.readFileSync(volatilePath, "utf-8")) as VolatileConfig;
  const volatileSet = new Set(volatileConfig.headers.map((h) => h.toLowerCase()));

  const fixtureFiles = fs
    .readdirSync(fixturesDir)
    .filter((f) => f.endsWith(".json"))
    .sort();

  if (fixtureFiles.length === 0) {
    console.error(`Error: no fixture JSON files found in ${fixturesDir}`);
    process.exit(2);
  }

  const outcomes: CaseOutcome[] = [];
  const encoder = new TextEncoder();

  for (const file of fixtureFiles) {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(fixturesDir, file), "utf-8"),
    ) as Fixture;
    const diffs: string[] = [];
    let actualStatus = 0;

    try {
      const actual = await sendRequest(
        baseUrl,
        fixture.request.method,
        fixture.request.path,
        fixture.request.headers,
      );
      actualStatus = actual.status;

      if (actual.status !== fixture.response.status) {
        diffs.push(`status: expected ${fixture.response.status}, got ${actual.status}`);
      }

      diffs.push(...diffHeaders(fixture.response.headers, actual.headers, volatileSet));

      const expectedRawBytes = base64ToBytes(fixture.response.bodyBase64);
      const expectedOriginBytes = encoder.encode(fixture.origin);
      let expectedNorm = replaceBytes(expectedRawBytes, expectedOriginBytes, ORIGIN_PLACEHOLDER);
      let actualNorm = replaceBytes(actual.bodyBytes, targetOriginBytes, ORIGIN_PLACEHOLDER);

      const escapedExpectedOrigin = encoder.encode(escapeJsonSlashes(fixture.origin));
      if (containsBytes(expectedNorm, escapedExpectedOrigin)) {
        const escapedTargetOrigin = encoder.encode(escapeJsonSlashes(targetOrigin));
        expectedNorm = replaceBytes(
          expectedNorm,
          escapedExpectedOrigin,
          ESCAPED_ORIGIN_PLACEHOLDER,
        );
        actualNorm = replaceBytes(actualNorm, escapedTargetOrigin, ESCAPED_ORIGIN_PLACEHOLDER);
      }

      if (!bytesEqual(expectedNorm, actualNorm)) {
        const offset = firstDiffOffset(expectedNorm, actualNorm);
        diffs.push(
          `body mismatch at normalized byte ${offset} (expected ${expectedNorm.byteLength} bytes, got ${actualNorm.byteLength} bytes)` +
            `\n      expected: ${snippetAround(expectedNorm, offset)}` +
            `\n      actual:   ${snippetAround(actualNorm, offset)}`,
        );
      }
    } catch (err) {
      diffs.push(`request failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    outcomes.push({
      fixture,
      actualStatus,
      passed: diffs.length === 0,
      diffs,
    });
  }

  const rows = outcomes.map((o) => ({
    result: o.passed ? "PASS" : "FAIL",
    status: `${o.actualStatus}/${o.fixture.response.status}`,
    method: o.fixture.request.method,
    path: o.fixture.request.path,
    accept: o.fixture.request.headers.Accept ?? "<none>",
    name: o.fixture.name,
  }));

  const wResult = 6;
  const wStatus = Math.max(6, ...rows.map((r) => r.status.length));
  const wMethod = Math.max(6, ...rows.map((r) => r.method.length));
  const wPath = Math.max(4, ...rows.map((r) => r.path.length));
  const wAccept = Math.max(6, ...rows.map((r) => r.accept.length));

  console.log(`Conformance against ${targetOrigin} (${fixtureFiles.length} fixtures)`);
  console.log("");
  console.log(
    `${pad("RESULT", wResult)}  ${pad("STATUS", wStatus)}  ${pad("METHOD", wMethod)}  ${pad("PATH", wPath)}  ${pad("ACCEPT", wAccept)}  FIXTURE`,
  );
  console.log(
    `${"-".repeat(wResult)}  ${"-".repeat(wStatus)}  ${"-".repeat(wMethod)}  ${"-".repeat(wPath)}  ${"-".repeat(wAccept)}  ${"-".repeat(24)}`,
  );

  for (const r of rows) {
    console.log(
      `${pad(r.result, wResult)}  ${pad(r.status, wStatus)}  ${pad(r.method, wMethod)}  ${pad(r.path, wPath)}  ${pad(r.accept, wAccept)}  ${r.name}`,
    );
  }

  const failed = outcomes.filter((o) => !o.passed);
  const passedCount = outcomes.length - failed.length;

  console.log("");
  console.log(`Summary: ${passedCount}/${outcomes.length} passed, ${failed.length} failed.`);

  if (failed.length > 0) {
    console.log("\nFailures:");
    for (const f of failed) {
      console.log(`\n- ${f.fixture.name} (${f.fixture.request.method} ${f.fixture.request.path}):`);
      for (const d of f.diffs) {
        console.log(`    * ${d}`);
      }
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
