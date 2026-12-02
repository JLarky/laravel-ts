import { currentRequest } from "./request.ts";

/** Databases take offsets and limits as signed 64-bit integers (Rust: `i64::MAX`). */
export const MAX_ROWS = "9223372036854775807";
/** Pages stop at `u32::MAX` so `(page - 1) * per_page` can't overflow. */
const MAX_PAGE = 4294967295;
const U64_MAX = 18446744073709551615n;

/** `.clamp(1, u32::MAX)` of `page.parse::<u64>()`; anything unparsable is page 1. */
export function pageNumber(requested: string | null | undefined): number {
  if (requested == null || !/^\+?[0-9]+$/.test(requested)) return 1;
  const digits = requested.replace(/^\+/, "").replace(/^0+(?=\d)/, "");
  if (digits.length > 10 && BigInt(digits) > U64_MAX) return 1; // u64 overflow is a parse error
  if (digits.length > 10) return MAX_PAGE;
  return Math.min(Math.max(Number(digits), 1), MAX_PAGE);
}

/** `NON_ALPHANUMERIC` minus `-_.~`: the characters a query component leaves unencoded. */
function encodeComponent(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function isUrl(path: string): boolean {
  return ["#", "//", "http://", "https://", "mailto:", "tel:", "sms:"].some((prefix) => path.startsWith(prefix));
}

/** `laravel::http::url::join`: an absolute URL from an origin and a path. */
function joinUrl(origin: string, path: string): string {
  if (isUrl(path)) return path;
  const question = path.indexOf("?");
  const query = question === -1 ? undefined : path.slice(question + 1);
  const bare = (question === -1 ? path : path.slice(0, question)).replace(/^\/+|\/+$/g, "");
  let url = origin;
  if (bare) url += "/" + bare;
  if (query !== undefined) url += "?" + query;
  return url;
}

/** Which page a paginator holds, and how its URLs are built. */
export interface Page {
  current: number;
  perPage: number;
  /** 0-based index of the page's first item. */
  offset: number;
  /** The URL the page links are built from (origin + path of the request, or `/` outside one). */
  path: string;
}

/** Read the page from the current request's `page` query parameter, as `paginate` does. */
export function pageFromRequest(perPage: number): Page {
  const request = currentRequest();
  let path = "/";
  let requested: string | null = null;
  if (request) {
    path = joinUrl(request.origin, request.path);
    requested = new URLSearchParams(request.query).get("page");
  }
  const per = Math.max(Math.trunc(perPage) || 0, 1);
  const current = pageNumber(requested);
  return { current, perPage: per, offset: (current - 1) * per, path };
}

interface PageLink {
  url: string | null;
  label: string;
  page?: number | null;
  active: boolean;
}

const ON_EACH_SIDE = 3;

/**
 * A page of items with the total and links, serialising exactly as Laravel Rust's `Paginator`
 * (field order: current_page, data, first_page_url, from, last_page, last_page_url, links,
 * next_page_url, path, per_page, prev_page_url, to, total).
 */
export class Paginator<T> {
  #onEachSide = ON_EACH_SIDE;
  readonly items: T[];
  readonly total: number;
  private readonly page: Page;

  constructor(items: T[], total: number, page: Page) {
    this.items = items;
    this.total = total;
    this.page = page;
  }

  /**
   * A paginator for `items` out of `total`, with page URLs from the current request
   * (Laravel Rust's `Paginator::new`).
   */
  static of<T>(items: T[], total: number, perPage: number, currentPage: number): Paginator<T> {
    const page = pageFromRequest(perPage);
    const current = pageNumber(String(currentPage));
    return new Paginator(items, total, { ...page, current, offset: (current - 1) * page.perPage });
  }

  /** How many pages `links` shows on each side of the current page (default 3). */
  onEachSide(count: number): this {
    this.#onEachSide = count;
    return this;
  }

  get currentPage(): number {
    return this.page.current;
  }

  get perPage(): number {
    return this.page.perPage;
  }

  get lastPage(): number {
    return Math.max(Math.ceil(this.total / this.page.perPage), 1);
  }

  hasMorePages(): boolean {
    return this.currentPage < this.lastPage;
  }

  /** URL of page `n`: `{path}?page={n}`. */
  url(n: number): string {
    const path = this.page.path;
    const hash = path.indexOf("#");
    const base = hash === -1 ? path : path.slice(0, hash);
    const fragment = hash === -1 ? "" : path.slice(hash);
    return `${base}${base.includes("?") ? "&" : "?"}page=${encodeComponent(String(Math.max(n, 1)))}${fragment}`;
  }

  previousPageUrl(): string | null {
    return this.currentPage > 1 ? this.url(this.currentPage - 1) : null;
  }

  nextPageUrl(): string | null {
    return this.hasMorePages() ? this.url(this.currentPage + 1) : null;
  }

  #links(): PageLink[] {
    const current = this.currentPage;
    const links: PageLink[] = [
      { url: this.previousPageUrl(), label: "&laquo; Previous", page: current > 1 ? current - 1 : null, active: false },
    ];
    this.#windows().forEach(([from, to], index) => {
      if (index > 0) links.push({ url: null, label: "...", active: false });
      for (let page = from; page <= to; page++) {
        links.push({ url: this.url(page), label: String(page), page, active: page === current });
      }
    });
    links.push({
      url: this.nextPageUrl(),
      label: "Next &raquo;",
      page: this.hasMorePages() ? current + 1 : null,
      active: false,
    });
    return links;
  }

  /** The runs of page numbers `links` shows, with a gap between runs. */
  #windows(): [number, number][] {
    const current = this.currentPage;
    const last = this.lastPage;
    const side = this.#onEachSide;
    if (last < side * 2 + 8) return [[1, last]];
    const window = side + 4;
    const start: [number, number] = [1, 2];
    const finish: [number, number] = [last - 1, last];
    if (current <= window) return [[1, window + side], finish];
    if (current > last - window) return [start, [last + 1 - (window + side), last]];
    return [start, [current - side, current + side], finish];
  }

  toJSON() {
    const count = this.items.length;
    const from = count === 0 ? null : this.page.offset + 1;
    const to = count === 0 ? null : this.page.offset + count;
    return {
      current_page: this.currentPage,
      data: this.items,
      first_page_url: this.url(1),
      from,
      last_page: this.lastPage,
      last_page_url: this.url(this.lastPage),
      links: this.#links().map((link) =>
        link.label === "..." ? link : { url: link.url, label: link.label, page: link.page, active: link.active },
      ),
      next_page_url: this.nextPageUrl(),
      path: this.page.path,
      per_page: this.perPage,
      prev_page_url: this.previousPageUrl(),
      to,
      total: this.total,
    };
  }
}
