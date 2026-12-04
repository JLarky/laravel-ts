export interface SentFile {
  name: string;
  fileName: string;
  contentType: string;
  contents: Uint8Array;
}

export type SentBody =
  | { tag: "bytes"; body: Uint8Array }
  | { tag: "multipart"; fields: [string, string][]; files: SentFile[] };

/** `request.rs:12` */
export class Request {
  readonly method: string;
  readonly url: string;
  readonly headers: Map<string, string>;
  body: SentBody;

  constructor(method: string, url: string, headers: Map<string, string>, body: SentBody) {
    this.method = method;
    this.url = url;
    this.headers = headers;
    this.body = body;
  }

  header(name: string): string | undefined {
    const key = name.toLowerCase();
    for (const [k, v] of this.headers) {
      if (k.toLowerCase() === key) return v;
    }
    return undefined;
  }

  hasHeader(name: string, value: string): boolean {
    return this.header(name) === value;
  }

  bodyBytes(): Uint8Array {
    return this.body.tag === "bytes" ? this.body.body : new Uint8Array();
  }

  json<T>(): T {
    return JSON.parse(new TextDecoder().decode(this.bodyBytes())) as T;
  }

  data(): Record<string, unknown> {
    if (this.body.tag === "multipart") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of this.body.fields) out[k] = v;
      return out;
    }
    const ct = this.header("content-type") ?? "";
    const raw = this.bodyBytes();
    if (ct.startsWith("application/x-www-form-urlencoded")) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of new URLSearchParams(new TextDecoder().decode(raw))) out[k] = v;
      return out;
    }
    try {
      const parsed = JSON.parse(new TextDecoder().decode(raw));
      return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }

  files(): SentFile[] {
    return this.body.tag === "multipart" ? this.body.files : [];
  }

  hasFile(name: string, fileName: string): boolean {
    return this.files().some((f) => f.name === name && f.fileName === fileName);
  }
}