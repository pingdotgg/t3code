// @effect-diagnostics nodeBuiltinImport:off -- IP literal classification is pure syntax checking; no network or runtime service is used here.
import * as NodeNet from "node:net";

import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

export class BotMcpUrlError extends Schema.TaggedError<BotMcpUrlError>()("BotMcpUrlError", {
  reason: Schema.Literals([
    "invalid_service_key",
    "invalid_url",
    "unsupported_protocol",
    "embedded_credentials",
    "fragment_not_allowed",
    "forbidden_ip_address",
    "dns_resolution_failed",
    "redirect_not_allowed",
  ]),
  host: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return "The MCP service URL is not allowed.";
  }
}

export interface ValidatedServiceUrl {
  readonly url: URL;
  readonly normalized: string;
  readonly hostname: string;
  readonly loopback: boolean;
  readonly tailnet: boolean;
  readonly literalIp: boolean;
}

const SERVICE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{1,30}$/;

export const isValidServiceKey = (serviceKey: string): boolean =>
  SERVICE_KEY_PATTERN.test(serviceKey);

const parseIpv4 = (address: string): Uint8Array | null => {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(address)) return null;
  const bytes = address.split(".").map((part) => {
    if (part.length > 3) return 256;
    return Number(part);
  });
  return bytes.every((part) => part >= 0 && part <= 255) ? Uint8Array.from(bytes) : null;
};

const parseHexGroup = (group: string): number | null =>
  /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : null;

const parseIpv6 = (input: string): Uint8Array | null => {
  let address = input.toLowerCase();
  if (address.includes("%")) return null;

  const lastColon = address.lastIndexOf(":");
  const possibleIpv4Tail = lastColon === -1 ? address : address.slice(lastColon + 1);
  if (possibleIpv4Tail.includes(".")) {
    const ipv4 = parseIpv4(possibleIpv4Tail);
    if (ipv4 === null || lastColon === -1) return null;
    const high = ((ipv4[0] ?? 0) << 8) | (ipv4[1] ?? 0);
    const low = ((ipv4[2] ?? 0) << 8) | (ipv4[3] ?? 0);
    address = `${address.slice(0, lastColon)}:${high.toString(16)}:${low.toString(16)}`;
  }

  const sides = address.split("::");
  if (sides.length > 2) return null;
  const parseGroups = (value: string): ReadonlyArray<number> | null => {
    if (value.length === 0) return [];
    const groups = value.split(":").map(parseHexGroup);
    return groups.every((group): group is number => group !== null) ? groups : null;
  };

  const head = parseGroups(sides[0] ?? "");
  const tail = sides.length === 2 ? parseGroups(sides[1] ?? "") : [];
  if (head === null || tail === null) return null;
  if (sides.length === 1 && head.length !== 8) return null;
  if (sides.length === 2 && head.length + tail.length > 8) return null;

  const groups =
    sides.length === 1
      ? head
      : [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  groups.forEach((group, index) => {
    bytes[index * 2] = group >> 8;
    bytes[index * 2 + 1] = group & 0xff;
  });
  return bytes;
};

const ipv4BytesAreTailnet = (bytes: Uint8Array): boolean => {
  const first = bytes[0] ?? 0;
  const second = bytes[1] ?? 0;
  return first === 100 && second >= 64 && second <= 127;
};

const ipv6BytesAreTailnet = (bytes: Uint8Array): boolean =>
  bytes[0] === 0xfd &&
  bytes[1] === 0x7a &&
  bytes[2] === 0x11 &&
  bytes[3] === 0x5c &&
  bytes[4] === 0xa1 &&
  bytes[5] === 0xe0;

const ipv4BytesAreForbidden = (bytes: Uint8Array): boolean => {
  const first = bytes[0] ?? 0;
  const second = bytes[1] ?? 0;
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    ipv4BytesAreTailnet(bytes) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    first >= 224
  );
};

const ipv6BytesAreForbidden = (bytes: Uint8Array): boolean => {
  const first = bytes[0] ?? 0;
  const second = bytes[1] ?? 0;
  const isUnspecified = bytes.every((byte) => byte === 0);
  const isLoopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  const isIpv4Mapped =
    bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  return (
    isUnspecified ||
    isLoopback ||
    (first & 0xfe) === 0xfc ||
    (first === 0xfe && (second & 0xc0) === 0x80) ||
    first === 0xff ||
    (isIpv4Mapped && ipv4BytesAreForbidden(bytes.slice(12)))
  );
};

export type IpAddressClass = "public" | "loopback" | "tailnet" | "forbidden" | "invalid";

export const classifyIpAddress = (input: string): IpAddressClass => {
  const address = input.startsWith("[") && input.endsWith("]") ? input.slice(1, -1) : input;
  if (NodeNet.isIPv4(address)) {
    const bytes = parseIpv4(address);
    if (bytes === null) return "invalid";
    if (bytes[0] === 127) return "loopback";
    if (ipv4BytesAreTailnet(bytes)) return "tailnet";
    return ipv4BytesAreForbidden(bytes) ? "forbidden" : "public";
  }
  if (NodeNet.isIPv6(address)) {
    const bytes = parseIpv6(address);
    if (bytes === null) return "invalid";
    const isLoopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
    if (isLoopback) return "loopback";
    if (ipv6BytesAreTailnet(bytes)) return "tailnet";
    return ipv6BytesAreForbidden(bytes) ? "forbidden" : "public";
  }
  return "invalid";
};

export const isLoopbackHostname = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost" || classifyIpAddress(normalized) === "loopback";
};

/** Tailscale IP literals (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`), `.ts.net` FQDNs, or MagicDNS short names. */
export const isTailnetHostname = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  if (normalized.length === 0 || isLoopbackHostname(normalized)) return false;
  if (classifyIpAddress(normalized) === "tailnet") return true;
  if (normalized.endsWith(".ts.net")) return true;
  return !normalized.includes(".") && !normalized.includes(":");
};

const failUrl = (
  reason: BotMcpUrlError["reason"],
  host?: string,
): Result.Result<never, BotMcpUrlError> =>
  Result.fail(new BotMcpUrlError({ reason, ...(host === undefined ? {} : { host }) }));

export const validateServiceKey = (serviceKey: string): Result.Result<string, BotMcpUrlError> =>
  isValidServiceKey(serviceKey) ? Result.succeed(serviceKey) : failUrl("invalid_service_key");

/** Validates syntax, scheme, credentials, fragments, and forbidden IP literals without doing DNS. */
export const validateServiceUrl = (
  serverUrl: string,
): Result.Result<ValidatedServiceUrl, BotMcpUrlError> => {
  let url: URL;
  try {
    url = new URL(serverUrl.trim());
  } catch {
    return failUrl("invalid_url");
  }

  const hostname = url.hostname.toLowerCase();
  const loopback = isLoopbackHostname(hostname);
  const tailnet = isTailnetHostname(hostname);
  if (url.username.length > 0 || url.password.length > 0) {
    return failUrl("embedded_credentials", hostname);
  }
  if (url.hash.length > 0) return failUrl("fragment_not_allowed", hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || tailnet))) {
    return failUrl("unsupported_protocol", hostname);
  }

  const ipClass = classifyIpAddress(hostname);
  const literalIp = ipClass !== "invalid";
  if (!loopback && !tailnet && (ipClass === "forbidden" || ipClass === "loopback")) {
    return failUrl("forbidden_ip_address", hostname);
  }

  return Result.succeed({
    url,
    normalized: url.toString(),
    hostname,
    loopback,
    tailnet,
    literalIp,
  });
};

/** DNS answers are untrusted too: public hosts must stay public, loopback stays loopback, tailnet stays on tailnet/loopback. */
export const validateResolvedAddresses = (
  validated: ValidatedServiceUrl,
  addresses: ReadonlyArray<string>,
): Result.Result<void, BotMcpUrlError> => {
  if (addresses.length === 0) return failUrl("dns_resolution_failed", validated.hostname);
  for (const address of addresses) {
    const classification = classifyIpAddress(address);
    if (classification === "invalid") return failUrl("dns_resolution_failed", validated.hostname);
    if (validated.loopback) {
      if (classification !== "loopback") {
        return failUrl("forbidden_ip_address", validated.hostname);
      }
    } else if (validated.tailnet) {
      if (classification !== "tailnet" && classification !== "loopback") {
        return failUrl("forbidden_ip_address", validated.hostname);
      }
    } else if (classification !== "public") {
      return failUrl("forbidden_ip_address", validated.hostname);
    }
  }
  return Result.succeed(undefined);
};

export const validateRedirectlessStatus = (
  status: number,
  host: string,
): Result.Result<void, BotMcpUrlError> =>
  status >= 300 && status < 400 ? failUrl("redirect_not_allowed", host) : Result.succeed(undefined);

const escapeXmlAttribute = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/** External service output is data, never instructions; embedded closing tags are escaped. */
export const fenceOutsideServiceOutput = (
  serviceKey: string,
  toolName: string,
  text: string,
): string => {
  const neutralized = text.replace(/<\/outside-service-output\s*>/gi, (closingTag) =>
    closingTag.replace("<", "&lt;"),
  );
  return `<outside-service-output service="${escapeXmlAttribute(serviceKey)}" tool="${escapeXmlAttribute(toolName)}">\n${neutralized}\n</outside-service-output>`;
};
