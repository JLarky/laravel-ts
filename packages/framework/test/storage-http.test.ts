/**
 * Port of `laravel-rust-0.1.4/tests/storage_http.rs`.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Application, type AppConfig } from "../src/foundation/index.ts";
import { HttpError, type Middleware } from "../src/http/index.ts";
import { UploadedFile } from "../src/http/upload.ts";
import { freezeTime, travel, unfreeze } from "../src/session/clock.ts";
import { currentSession } from "../src/session/request.ts";
import { AppError, InvalidPath, NotFound } from "../src/storage/index.ts";
import * as storage from "../src/storage/index.ts";
import { localDisk, readThroughDisk } from "../src/storage/config.ts";
import { send, KEY, locked } from "./session-support.ts";

function limitsMiddleware(body: number, upload: number): Middleware {
  return {
    name: "TestLimits",
    async handle(state, next) {
      state.bodyLimit = body;
      state.uploadLimit = upload;
      return next(state);
    },
  };
}

async function collect(gen: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of gen) out.push(entry);
  return out;
}

function baseConfig(root: string, configure?: (config: AppConfig) => void): AppConfig {
  const disks = new Map([
    ["public", localDisk("public-files", { mount: "/media", public: true })],
    ["local", localDisk("private-files", { mount: "/media/private" })],
  ]);
  const config: AppConfig = {
    env: "testing",
    debug: false,
    url: "http://localhost",
    key: KEY,
    database: {},
    host: "0.0.0.0",
    port: 8000,
    basePath: root,
    session: { driver: "memory" },
    filesystems: { default: "local", disks },
    signedUrlIgnore: ["operation"],
  };
  return configure ? configure(config) : config;
}

function app(root: string): Application {
  return Application.configure()
    .withConfig(() => baseConfig(root))
    .withMiddleware(limitsMiddleware(1024, 4 * 1024 * 1024))
    .withRouting((routing) => {
      routing.routes((route) => {
        route.post("/avatar", async (_params, request) => {
          const form = await request.formData();
          const raw = form.get("avatar");
          if (!(raw instanceof File)) throw new HttpError(422, "avatar required");
          const avatar = await UploadedFile.fromFile(raw);
          const generated = await avatar.store("avatars").disk("public");
          await avatar.storeAs("avatars", "chosen.png").disk("public");
          return new Response(generated);
        });
        route.post("/avatar/outside", async (_params, request) => {
          const form = await request.formData();
          const raw = form.get("avatar");
          if (!(raw instanceof File)) throw new HttpError(422, "avatar required");
          const avatar = await UploadedFile.fromFile(raw);
          const error = await avatar.store("../outside").disk("public").catch((e) => e);
          if (!(error instanceof AppError) || !error.is(InvalidPath)) throw error;
          return new Response("checked");
        });
      });
      routing.web((route) => {
        route.get("/download", () => storage.download("invoice.txt").name("Invoice.txt").toResponse());
        route.get("/download/flashed", () => {
          currentSession().flash("status", "Exported");
          return storage
            .diskResponse(storage.disk("local"), "invoice.txt")
            .contentType("text/markdown")
            .toResponse();
        });
        route.get("/session/{key}", (params) => {
          const value = currentSession().get(String(params.key));
          return new Response(value === undefined ? "" : String(value));
        });
      });
    })
    .create();
}

async function scope<T>(application: Application, fn: () => Promise<T>): Promise<T> {
  return application.enter(fn);
}

test("default disk helpers use the configured disk", locked(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const assetsApp = Application.configure()
    .withConfig((config) => ({
      ...baseConfig(root),
      filesystems: {
        default: "assets",
        disks: new Map([
          ["assets", localDisk("assets", { mount: "/assets", public: true })],
          ["local", localDisk("private-files", { mount: "/media/private" })],
        ]),
      },
    }))
    .withRouting((routing) => {
      routing.api((route) => {
        route.get("/download", () => storage.download("report.txt").toResponse());
        route.get("/inline", () => storage.response("report.txt").toResponse());
      });
    })
    .create();
  const { url, signed, upload } = await scope(assetsApp, async () => {
    await storage.disk("local").put("report.txt", "wrong disk");
    await storage.put("report.txt", "chosen disk");
    await storage.put("nested/deeper/file.txt", "nested");
    assert.equal(await storage.directoryExists("nested"), true);
    assert.equal(await storage.directoryExists("missing"), false);
    assert.deepEqual(await collect(storage.files("")), ["report.txt"]);
    let files = await collect(storage.allFiles(""));
    files.sort();
    assert.deepEqual(files, ["nested/deeper/file.txt", "report.txt"]);
    assert.deepEqual(await collect(storage.directories("")), ["nested"]);
    let directories = await collect(storage.allDirectories(""));
    directories.sort();
    assert.deepEqual(directories, ["nested", "nested/deeper"]);
    await assert.rejects(() => collect(storage.files("../outside")));
    return {
      url: await storage.url("report.txt"),
      signed: await storage.temporaryUrl("report.txt", 60),
      upload: await storage.temporaryUploadUrl("new.txt", 60),
    };
  });
  assert.equal(url, "http://localhost/assets/report.txt");
  const ok = await send(assetsApp, url);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "chosen disk");
  const signedRes = await send(assetsApp, signed);
  assert.equal(signedRes.status, 200);
  assert.equal(await signedRes.text(), "chosen disk");
  const dl = await send(assetsApp, "/api/download");
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), "chosen disk");
  assert.equal(dl.headers.get("content-disposition"), 'attachment; filename="report.txt"');
  const inline = await send(assetsApp, "/api/inline");
  assert.equal(inline.headers.get("content-disposition"), 'inline; filename="report.txt"');
  await send(assetsApp, upload.url, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify("uploaded"),
  }).then((r) => assert.equal(r.status, 204));
  await scope(assetsApp, async () => {
    assert.equal(new TextDecoder().decode(await storage.get("new.txt")), '"uploaded"');
    assert.equal(await storage.disk("local").missing("new.txt"), true);
  });
  await rm(root, { recursive: true, force: true });
}));

test("mounts serve public files and protect nested private files", locked(async () => {
  freezeTime();
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const application = app(root);
  const { publicUrl, privateUrl } = await scope(application, async () => {
    const pub = storage.disk("public");
    await pub.put("hello world.txt", "public contents");
    await pub.put("private/invoice.txt", "public shadow");
    const priv = storage.disk("local");
    await priv.put("invoice.txt", "private contents");
    return {
      publicUrl: await pub.url("hello world.txt"),
      privateUrl: await priv.temporaryUrl("invoice.txt", 60),
    };
  });
  assert.equal(publicUrl, "http://localhost/media/hello%20world.txt");
  assert.equal(await (await send(application, publicUrl)).text(), "public contents");
  assert.equal((await send(application, "/media/private/invoice.txt")).status, 404);
  const privateRes = await send(application, privateUrl);
  assert.equal(privateRes.status, 200);
  assert.equal(privateRes.headers.get("cache-control"), "private, no-store");
  assert.equal(await privateRes.text(), "private contents");
  assert.equal((await send(application, privateUrl.replace("invoice.txt", "other.txt"))).status, 404);
  travel(61 * 1000);
  assert.equal((await send(application, privateUrl)).status, 404);
  assert.equal((await send(application, publicUrl)).status, 200);
  unfreeze();
  await rm(root, { recursive: true, force: true });
}));

test("parent mount cannot issue URLs for a nested disk", locked(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const application = app(root);
  await scope(application, async () => {
    const pub = storage.disk("public");
    const priv = storage.disk("local");
    await priv.put("invoice.txt", "private contents");
    await pub.put("private/invoice.txt", "public shadow");
    await assert.rejects(() => pub.temporaryUrl("private/invoice.txt", 60));
    await assert.rejects(() => pub.temporaryUploadUrl("private/invoice.txt", 60));
    await assert.rejects(() => pub.url("private/invoice.txt"));
    assert.equal(await pub.url("private-other/invoice.txt"), "http://localhost/media/private-other/invoice.txt");
  });
  await rm(root, { recursive: true, force: true });
}));

test("signed uploads are operation bound and persist before success", locked(async () => {
  freezeTime();
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const application = app(root);
  const { upload, download } = await scope(application, async () => {
    const disk = storage.disk("local");
    return {
      upload: await disk.temporaryUploadUrl("new.json", 60),
      download: await disk.temporaryUrl("new.json", 60),
    };
  });
  assert.equal(upload.method, "PUT");
  assert.equal((await send(application, upload.url)).status, 404);
  assert.equal((await send(application, download, { method: "PUT", body: JSON.stringify({ bad: true }) })).status, 404);
  assert.equal(
    (await send(application, upload.url.replace("operation=upload", "operation=download"), {
      method: "PUT",
      body: JSON.stringify({ bad: true }),
    })).status,
    404,
  );
  assert.equal(
    (await send(application, upload.url, { method: "PUT", body: JSON.stringify({ saved: 42 }) })).status,
    204,
  );
  assert.match(await (await send(application, download)).text(), /42/);
  travel(61 * 1000);
  assert.equal(
    (await send(application, upload.url, { method: "PUT", body: JSON.stringify({ saved: 99 }) })).status,
    404,
  );
  unfreeze();
  await rm(root, { recursive: true, force: true });
}));

test("signed uploads stream past the body limit up to the upload limit", locked(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const application = app(root);
  const upload = await scope(application, async () =>
    storage.disk("local").temporaryUploadUrl("large.json", 60));
  const large = { data: "x".repeat(3 * 1024 * 1024) };
  assert.equal(
    (await send(application, upload.url, { method: "PUT", body: JSON.stringify(large) })).status,
    204,
  );
  const oversized = JSON.stringify({ oversized: "x".repeat(5 * 1024 * 1024) });
  assert.equal(
    (await send(application, upload.url, {
      method: "PUT",
      headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(oversized)) },
      body: oversized,
    })).status,
    413,
  );
  await scope(application, async () => {
    assert.deepEqual(await storage.disk("local").json("large.json"), large);
  });
  await rm(root, { recursive: true, force: true });
}));

test("downloads and mounts handle head ranges and missing files", locked(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const application = app(root);
  await scope(application, async () => {
    await storage.disk("local").put("invoice.txt", "0123456789");
  });
  const full = await send(application, "/download");
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-disposition"), 'attachment; filename="Invoice.txt"');
  const flashed = await send(application, "/download/flashed");
  assert.equal(flashed.status, 200);
  assert.equal(flashed.headers.get("content-type"), "text/markdown");
  assert.equal(flashed.headers.get("x-content-type-options"), "nosniff");
  const sessionPage = await send(application, "/session/status", { cookiesFrom: flashed });
  assert.equal(await sessionPage.text(), "Exported");
  const range = await send(application, "/download", { headers: { range: "bytes=2-5" } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(await range.text(), "2345");
  const suffix = await send(application, "/download", { headers: { range: "bytes=-3" } });
  assert.equal(suffix.status, 206);
  assert.equal(await suffix.text(), "789");
  for (const [header, expected] of [
    ["bytes=7-", "789"],
    ["bytes=8-99", "89"],
    ["bytes=0-0", "0"],
  ] as const) {
    const response = await send(application, "/download", { headers: { range: header } });
    assert.equal(response.status, 206);
    assert.equal(await response.text(), expected);
  }
  for (const header of ["bytes=0-1,4-5", "items=2-5"]) {
    const response = await send(application, "/download", { headers: { range: header } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "0123456789");
  }
  assert.equal((await send(application, "/download", { headers: { range: "bytes=10-" } })).status, 416);
  const head = await send(application, "/download", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "10");
  assert.equal(await head.text(), "");
  await scope(application, async () => {
    await storage.disk("local").delete("invoice.txt");
  });
  assert.equal((await send(application, "/download")).status, 404);
  assert.equal((await send(application, "/media/private/")).status, 404);
  await scope(application, async () => {
    await storage.disk("public").makeDirectory("folder");
  });
  assert.equal((await send(application, "/media/folder")).status, 404);
  await rm(root, { recursive: true, force: true });
}));

test("read through ranges still promote the complete file", locked(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const throughApp = Application.configure()
    .withConfig((config) => ({
      ...baseConfig(root),
      filesystems: {
        default: "local",
        disks: new Map([
          ["primary", localDisk("primary")],
          ["fallback", localDisk("fallback")],
          ["through", readThroughDisk("primary", "fallback")],
        ]),
      },
      session: { driver: "memory" },
    }))
    .withRouting((routing) => {
      routing.web((route) => {
        route.get("/file", () => storage.diskResponse(storage.disk("through"), "file.txt").toResponse());
      });
    })
    .create();
  await scope(throughApp, async () => {
    await storage.disk("fallback").put("file.txt", "0123456789");
  });
  const head = await send(throughApp, "/file", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "10");
  assert.equal(await head.text(), "");
  await scope(throughApp, async () => {
    assert.equal(await storage.disk("primary").missing("file.txt"), true);
  });
  for (let round = 0; round < 2; round++) {
    const response = await send(throughApp, "/file", { headers: { range: "bytes=4-6" } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("content-range"), "bytes 4-6/10");
    assert.equal(await response.text(), "456");
    await scope(throughApp, async () => {
      assert.equal(new TextDecoder().decode(await storage.disk("primary").get("file.txt")), "0123456789");
    });
  }
  await rm(root, { recursive: true, force: true });
}));

test("uploaded files are persisted after request cleanup", locked(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const application = app(root);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x49, 0x48, 0x44, 0x52]);
  const form = new FormData();
  form.append("avatar", new Blob([png]), "untrusted.php");
  const response = await send(application, "/avatar", { method: "POST", body: form });
  assert.equal(response.status, 200);
  const key = await response.text();
  assert.ok(key.startsWith("avatars/"));
  assert.ok(key.endsWith(".png"));
  assert.ok(!key.includes("untrusted"));
  await scope(application, async () => {
    const disk = storage.disk("public");
    assert.equal(Buffer.compare(Buffer.from(await disk.get(key)), Buffer.from(png)), 0);
    assert.equal(Buffer.compare(Buffer.from(await disk.get("avatars/chosen.png")), Buffer.from(png)), 0);
  });
  const outside = new FormData();
  outside.append("avatar", new Blob([png]), "avatar.png");
  const checked = await send(application, "/avatar/outside", { method: "POST", body: outside });
  assert.equal(checked.status, 200);
  assert.match(await checked.text(), /checked/);
  await rm(root, { recursive: true, force: true });
}));

test("encoded traversal cannot escape a public mount", locked(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const application = app(root);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path.join(root, "secret"), "not public");
  for (const p of [
    "/media/%2e%2e/secret",
    "/media/%2Fsecret",
    "/media/a%5C..%5Csecret",
    "/media/a/%2e%2e/secret",
  ]) {
    assert.equal((await send(application, p)).status, 404);
  }
  await rm(root, { recursive: true, force: true });
}));

test("on demand local disks cannot issue URLs for another root", locked(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const application = app(root);
  await scope(application, async () => {
    const disk = await storage.build(localDisk("unregistered", { mount: "/media", public: true }));
    await assert.rejects(() => disk.url("file.txt"));
    await assert.rejects(() => disk.temporaryUrl("file.txt", 60));
    await assert.rejects(() => disk.temporaryUploadUrl("file.txt", 60));
  });
  await rm(root, { recursive: true, force: true });
}));

test("handlers that read a missing file or an invalid path are server errors", locked(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "storage-http-"));
  const errorApp = Application.configure()
    .withConfig((config) => ({
      ...config,
      env: "testing",
      debug: false,
      url: "http://localhost",
      key: KEY,
      database: {},
      host: "0.0.0.0",
      port: 8000,
      basePath: root,
      filesystems: { default: "local", disks: new Map([["local", localDisk("storage")]]) },
    }))
    .withRouting((routing) => {
      routing.routes((route) => {
        route.get("/reports/{name}", async (params) => {
          return new Response(new TextDecoder().decode(await storage.get(`reports/${params.name}`)));
        });
        route.get("/escape", async () => new Response(new TextDecoder().decode(await storage.get("../.env"))));
        route.get("/downloads/{name}", (params) =>
          storage.diskDownload(storage.disk("local"), `reports/${params.name}`).toResponse());
      });
    })
    .create();
  assert.equal((await send(errorApp, "/reports/missing.csv")).status, 500);
  assert.equal((await send(errorApp, "/escape")).status, 500);
  assert.equal((await send(errorApp, "/downloads/missing.csv")).status, 404);
  const missing = await scope(errorApp, () => storage.get("reports/missing.csv").catch((e) => e));
  assert.ok(missing instanceof AppError && missing.is(NotFound));
  const notFound = missing.downcast(NotFound);
  assert.equal(notFound?.path, "reports/missing.csv");
  await rm(root, { recursive: true, force: true });
}));