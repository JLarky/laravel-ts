import { expand } from "./template.ts";
import { encodeForm } from "./encode.ts";
import { ClientHttpError, InvalidRequest, redact } from "./error.ts";

export function resolveUrl(
  baseUrl: string | undefined,
  url: string | undefined,
  queryParts: string[],
  urlParameters: [string, string][] | undefined,
): string {
  if (!url) {
    throw ClientHttpError.invalid(new InvalidRequest(
      "the HTTP request has no URL: start it with a verb, such as `get(url)`",
    ));
  }
  let joined = url;
  if (baseUrl && !url.startsWith("http://") && !url.startsWith("https://")) {
    joined = `${baseUrl.replace(/\/$/, "")}/${url.replace(/^\//, "")}`;
  }
  let expanded: string;
  try {
    expanded = expand(joined, urlParameters);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw ClientHttpError.invalid(new InvalidRequest(message));
  }

  let parsed: URL;
  try {
    parsed = new URL(expanded);
  } catch {
    if (!baseUrl && !expanded.includes("://")) {
      throw invalidUrl(expanded, "isn't absolute, and the request has no base URL");
    }
    throw invalidUrl(expanded, "must start with `http://` or `https://`");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw invalidUrl(expanded, "must start with `http://` or `https://`");
  }

  if (queryParts.length) {
    const existing = parsed.search ? parsed.search.slice(1) : "";
    const combined = [...(existing ? [existing] : []), ...queryParts].join("&");
    parsed.search = combined;
  }
  return parsed.href;
}

function invalidUrl(expanded: string, problem: string): ClientHttpError {
  return ClientHttpError.invalid(
    new InvalidRequest(`the HTTP request's URL \`${redact(expanded)}\` ${problem}`),
  );
}

export function appendQuery(url: string, pairs: [string, string][]): string {
  const encoded = encodeForm(pairs);
  return encoded ? `${url}${url.includes("?") ? "&" : "?"}${encoded}` : url;
}