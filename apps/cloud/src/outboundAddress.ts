import * as NodeNet from "node:net";

const loopback = new NodeNet.BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");
/** Networks that only this server can reach, cloud metadata services among them. */
const internal = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  // Multicast, reserved, and broadcast.
  ["224.0.0.0", 3],
] as const) {
  internal.addSubnet(network, prefix, "ipv4");
}
internal.addAddress("::", "ipv6");
// These two carry an IPv4 address that a gateway would call instead.
internal.addSubnet("64:ff9b::", 96, "ipv6");
internal.addSubnet("2002::", 16, "ipv6");
internal.addSubnet("fc00::", 7, "ipv6");
internal.addSubnet("fe80::", 10, "ipv6");
internal.addSubnet("ff00::", 8, "ipv6");

export type Place = "loopback" | "internal" | "public";

export const placeOfAddress = (address: string): Place => {
  // These also find an IPv4 address written as an IPv6 one.
  const family = NodeNet.isIPv4(address) ? "ipv4" : "ipv6";
  if (loopback.check(address, family)) return "loopback";
  return internal.check(address, family) ? "internal" : "public";
};

/**
 * `URL` has already turned other spellings of an IPv4 address, such as `0x7f.1`, into this one. A
 * name counts as public here, wherever it leads: check its addresses on connecting.
 */
export const placeOf = ({ hostname }: URL): Place => {
  const host = hostname.replace(/^\[|\]$|\.$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  return NodeNet.isIP(host) === 0 ? "public" : placeOfAddress(host);
};
