// `URL.parse` and `URL.canParse` are missing before Safari 17/18, and client code ships unpolyfilled.
export function parseUrl(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

/**
 * A URL in the form two spellings of one address share: `URL` normalization, no trailing slash on
 * the path. A saved secret goes only to the address it was saved for, by this comparison.
 */
export function urlDestination(url: string): string {
  const parsed = parseUrl(url);
  if (parsed === null) return url;
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.href;
}

export function isWebUrl(value: string): boolean {
  const protocol = parseUrl(value)?.protocol;
  return protocol === "http:" || protocol === "https:";
}
