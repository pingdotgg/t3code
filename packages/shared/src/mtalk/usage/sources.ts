export function normalizedUsageHubUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (url.hostname === "localhost" || url.hostname === "[::1]") url.hostname = "127.0.0.1";
    return `${url.origin}${url.pathname.replace(/(?:\/management\.html)?\/*$/i, "")}`;
  } catch {
    return value.trim().replace(/\/+$/, "");
  }
}
