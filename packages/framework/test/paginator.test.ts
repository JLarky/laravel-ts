// Pure paginator tests: expectations are copied from Laravel Rust's own tests
// (laravel-rust-0.1.4/tests/pagination.rs, docs/pagination.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Paginator, pageNumber, runWithRequestContext } from "../src/db/index.ts";

const request = (path: string, query = "") => ({ origin: "http://localhost", path, query });

test("page 2 of 3 serialises exactly as Laravel Rust (field order included)", () => {
  const page = runWithRequestContext(request("/books", "page=2&sort=title"), () =>
    Paginator.of([{ title: "D" }, { title: "E" }, { title: "F" }], 7, 3, 2),
  );
  const expected = {
    current_page: 2,
    data: [{ title: "D" }, { title: "E" }, { title: "F" }],
    first_page_url: "http://localhost/books?page=1",
    from: 4,
    last_page: 3,
    last_page_url: "http://localhost/books?page=3",
    links: [
      { url: "http://localhost/books?page=1", label: "&laquo; Previous", page: 1, active: false },
      { url: "http://localhost/books?page=1", label: "1", page: 1, active: false },
      { url: "http://localhost/books?page=2", label: "2", page: 2, active: true },
      { url: "http://localhost/books?page=3", label: "3", page: 3, active: false },
      { url: "http://localhost/books?page=3", label: "Next &raquo;", page: 3, active: false },
    ],
    next_page_url: "http://localhost/books?page=3",
    path: "http://localhost/books",
    per_page: 3,
    prev_page_url: "http://localhost/books?page=1",
    to: 6,
    total: 7,
  };
  assert.deepEqual(JSON.parse(JSON.stringify(page)), expected);
  // key order is part of the contract (byte-compatible output)
  assert.equal(JSON.stringify(page), JSON.stringify(expected));
});

test("the last page links no next page", () => {
  const page = runWithRequestContext(request("/books", "page=3"), () => Paginator.of(["G"], 7, 3, 3)).toJSON();
  assert.deepEqual([page.from, page.to, page.next_page_url], [7, 7, null]);
  assert.deepEqual(page.links[4], { url: null, label: "Next &raquo;", page: null, active: false });
});

test("a page that isn't a whole number of at least one is the first page", () => {
  for (const page of ["0", "-2", "two", "2.5", "", " 2", "1e3"]) assert.equal(pageNumber(page), 1, page);
  assert.equal(pageNumber(null), 1);
  assert.equal(pageNumber("+3"), 3);
  assert.equal(pageNumber("007"), 7);
  assert.equal(pageNumber("99999999999"), 4294967295); // clamped to u32::MAX
  assert.equal(pageNumber("99999999999999999999999"), 1); // overflows u64: not a number
});

const labels = (page: Paginator<unknown>) =>
  page
    .toJSON()
    .links.map((link) => link.label.replace(" &raquo;", "").replace("&laquo; ", ""))
    .join(" ");
const page = (current: number) => Paginator.of([], 200, 10, current);

test("links leave out the pages far from the current page", () => {
  assert.equal(labels(page(10)), "Previous 1 2 ... 7 8 9 10 11 12 13 ... 19 20 Next");
  assert.equal(labels(page(7)), "Previous 1 2 3 4 5 6 7 8 9 10 ... 19 20 Next");
  assert.equal(labels(page(8)), "Previous 1 2 ... 5 6 7 8 9 10 11 ... 19 20 Next");
  assert.equal(labels(page(14)), "Previous 1 2 ... 11 12 13 14 15 16 17 18 19 20 Next");
  assert.equal(labels(page(10).onEachSide(1)), "Previous 1 2 ... 9 10 11 ... 19 20 Next");
  assert.equal(labels(Paginator.of(Array(10).fill(0), 130, 10, 1)), "Previous 1 2 3 4 5 6 7 8 9 10 11 12 13 Next");
  assert.deepEqual(page(10).toJSON().links[3], { url: null, label: "...", active: false });
});

test("empty page: from/to null, last_page 1, outside a request the path is /", () => {
  const json = Paginator.of([], 0, 50, 1).toJSON();
  assert.equal(json.from, null);
  assert.equal(json.to, null);
  assert.equal(json.last_page, 1);
  assert.equal(json.path, "/");
  assert.equal(json.first_page_url, "/?page=1");
});

test("origin and path are joined like laravel::http::url::join", () => {
  const url = (path: string) =>
    runWithRequestContext({ origin: "https://example.com:8080", path, query: "" }, () => Paginator.of([], 0, 10, 1)).toJSON().path;
  assert.equal(url("/api/v1/chirps"), "https://example.com:8080/api/v1/chirps");
  assert.equal(url("/api/v1/chirps/"), "https://example.com:8080/api/v1/chirps");
  assert.equal(url("/"), "https://example.com:8080");
});
