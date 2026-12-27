import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";
import * as Result from "effect/Result";

/** What limits count one client by. An IPv6 machine changes its address freely within its /64. */
export function clientNetwork(ip: string): string {
  const parsed = NetAddress.ipFromString(ip);
  if (Result.isFailure(parsed)) return "unknown";
  const address = NetAddress.toCanonical(parsed.success);
  return NetAddress.isIpv4Address(address)
    ? NetAddress.formatIp(address)
    : IpNetwork.format(IpNetwork.fromAddressUnsafe(address, 64));
}
