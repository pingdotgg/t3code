import * as NodeNet from "node:net";

const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (NodeNet.isIPv4(host)) return host.startsWith("127.");
  return host === "::1";
};

/**
 * Where Dum-E may send an upstream credential: HTTPS anywhere, plain HTTP only to this machine.
 * A URL with userinfo is refused, since fetch would turn it into another credential.
 */
export const parseCredentialDestination = (text: string): URL | undefined => {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && isLoopbackHost(url.hostname) ? url : undefined;
};
