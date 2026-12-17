/** Mirrors the server's rule (apps/server/src/mcp/mcpUpstreamDestination.ts): https anywhere, http only to this machine, no userinfo. */
export function isAllowedNtfyServerUrl(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const url = new URL(text);
  if (url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return true;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return (
    url.protocol === "http:" &&
    (host === "localhost" ||
      host.endsWith(".localhost") ||
      host.startsWith("127.") ||
      host === "::1")
  );
}
