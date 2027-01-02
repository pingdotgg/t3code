import { isSecureRelayUrl } from "./relayUrl.ts";
import { parseUrl } from "./url.ts";

export interface IrohAddress {
  /** 64 lowercase hex characters: the host's public key. */
  readonly endpointId: string;
  /** Where to look for the host first. Without it, iroh looks the key up. */
  readonly relayUrl?: string;
}

const IROH_BASE_URL = /^iroh:\/\/([0-9a-f]{64})(?:[/?#]|$)/i;
const RELAY_PARAM = "relay";

/**
 * Reads `iroh://<endpoint id>/?relay=<url>`. The id comes from a pattern, not `URL.host`:
 * browsers and React Native disagree on hosts, and `URL.origin` is "null" for this scheme.
 */
export function parseIrohUrl(value: string): IrohAddress | null {
  const trimmed = value.trim();
  const endpointId = IROH_BASE_URL.exec(trimmed)?.[1]?.toLowerCase();
  if (endpointId === undefined) return null;
  const query = trimmed.split("#", 1)[0]!.split("?")[1];
  const relay = parseUrl(new URLSearchParams(query ?? "").get(RELAY_PARAM) ?? "");
  return {
    endpointId,
    ...(relay && isSecureRelayUrl(relay.href) ? { relayUrl: relay.href } : {}),
  };
}

/** The address without its relay hint, which can change while the machine stays the same. */
export const irohOrigin = (address: IrohAddress): string => `iroh://${address.endpointId}`;

/**
 * The local address of a forward to one machine. Cookies ignore ports, so on 127.0.0.1 the other
 * machine would receive this computer's own T3 Code sign-in. Chromium and Firefox resolve every
 * `*.localhost` name to loopback; Node may not, nor may Safari on older macOS.
 */
export const irohLocalHost = (endpointId: string, port: number): string =>
  `${endpointId.slice(0, 16)}.localhost:${port}`;

export const isIrohLocalHost = (hostname: string): boolean =>
  /^[0-9a-f]{16}\.localhost$/.test(hostname);

export function formatIrohUrl(address: IrohAddress): string {
  const query =
    address.relayUrl === undefined
      ? ""
      : `?${new URLSearchParams([[RELAY_PARAM, address.relayUrl]])}`;
  return `${irohOrigin(address)}/${query}`;
}
