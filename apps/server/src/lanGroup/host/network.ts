// @effect-diagnostics nodeBuiltinImport:off - Classifies socket addresses for the group port.
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import { resolveBoundEndpoints } from "../../environment/DirectEndpoints.ts";

/**
 * Groups are for the local network only, not a VPN or tailnet: loopback, RFC 1918 IPv4, and IPv6
 * unique-local or link-local, in plain or IPv4-mapped form.
 */
export const isLanAddress = (address: string | undefined): boolean => {
  if (address === undefined) return false;
  const ip = address.replace(/^::ffff:/i, "");
  if (NodeNet.isIPv4(ip)) {
    const [first = 0, second = 0] = ip.split(".").map(Number);
    return (
      first === 10 ||
      first === 127 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }
  const lower = ip.toLowerCase().split("%", 1)[0] ?? "";
  return (
    NodeNet.isIPv6(lower) &&
    (lower === "::1" || /^f[cd][0-9a-f]{2}:/.test(lower) || /^fe[89ab][0-9a-f]:/.test(lower))
  );
};

/** This machine's LAN IPv4 addresses, the ones invite links can name. */
export const lanAddresses = (platform: NodeJS.Platform): ReadonlyArray<string> =>
  resolveBoundEndpoints({
    platform,
    host: "0.0.0.0",
    port: 0,
    interfaces: NodeOS.networkInterfaces(),
  })
    .filter((endpoint) => endpoint.kind === "lan")
    .map((endpoint) => new URL(endpoint.httpBaseUrl).hostname)
    .filter((host) => NodeNet.isIPv4(host) && isLanAddress(host) && !host.startsWith("127."));
