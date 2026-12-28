import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

const isLoopbackHost = (hostname: string): boolean =>
  hostname.endsWith(".localhost") || isLocalLoopbackHost(hostname);

/**
 * Where T3 may send an upstream credential: HTTPS anywhere, plain HTTP only to this machine.
 * A URL with userinfo is refused, since fetch would turn it into another credential.
 */
export const parseCredentialDestination = (text: string): URL | undefined => {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && isLoopbackHost(url.hostname) ? url : undefined;
};
