export type Ipv4Class = "A" | "B" | "C" | "D" | "E";
export type Ipv4Scope =
  | "private"
  | "cgnat"
  | "loopback"
  | "link-local"
  | "multicast"
  | "reserved"
  | "public";
export type Ipv4BaseFormat = "dotted" | "integer" | "hex" | "binary";
export type SubnetSplitMode = "subnets" | "hosts";
export type SubnetSplitError = "invalid-value" | "too-many-subnets" | "too-many-hosts";

export interface MaskDetails {
  readonly prefix: number;
  readonly mask: number;
  readonly maskDotted: string;
  readonly maskHex: string;
  readonly maskBinary: string;
  readonly wildcard: number;
  readonly wildcardDotted: string;
  readonly totalAddresses: number;
  readonly usableHosts: number;
}

export interface SubnetDetails extends MaskDetails {
  readonly ip: number;
  readonly network: number;
  readonly networkDotted: string;
  readonly cidr: string;
  readonly broadcast: number;
  readonly broadcastDotted: string;
  readonly firstUsable: number;
  readonly firstUsableDotted: string;
  readonly lastUsable: number;
  readonly lastUsableDotted: string;
  readonly ipClass: Ipv4Class;
  readonly scope: Ipv4Scope;
}

export interface SubnetSplitPlan {
  readonly baseNetwork: number;
  readonly basePrefix: number;
  readonly newPrefix: number;
  readonly maskDotted: string;
  readonly subnetCount: number;
  readonly usablePerSubnet: number;
  readonly stride: number;
}

export interface SubnetSplitRow {
  readonly index: number;
  readonly network: string;
  readonly usableRange: string;
  readonly broadcast: string;
}

export interface Ipv4BaseValues {
  readonly ip: number;
  readonly dotted: string;
  readonly integer: string;
  readonly hex: string;
  readonly binary: string;
}

const MAX_UINT32 = 0xffffffff;
const MAX_USABLE_HOSTS = 2 ** 32 - 2;

export function parseIpv4(input: string): number | null {
  const match = /^\s*(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\s*$/.exec(input);
  if (!match) return null;
  let value = 0;
  for (let i = 1; i <= 4; i++) {
    const part = match[i]!;
    if (part.length > 1 && part.startsWith("0")) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value * 256 + octet) >>> 0;
  }
  return value;
}

function parseIpv4Integer(input: string): number | null {
  const trimmed = input.trim();
  if (!/^\d{1,10}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value <= MAX_UINT32 ? value : null;
}

export function parseIpv4Hex(input: string): number | null {
  const trimmed = input.trim();
  if (trimmed.includes(".")) {
    const parts = trimmed.split(".");
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
      if (!/^[0-9a-fA-F]{1,2}$/.test(part)) return null;
      value = (value * 256 + Number.parseInt(part, 16)) >>> 0;
    }
    return value;
  }
  const match = /^(?:0[xX])?([0-9a-fA-F]{1,8})$/.exec(trimmed);
  return match ? Number.parseInt(match[1]!, 16) >>> 0 : null;
}

export function parseIpv4Binary(input: string): number | null {
  const trimmed = input.trim();
  if (trimmed.includes(".")) {
    const parts = trimmed.split(".");
    if (parts.length !== 4 || parts.some((part) => !/^[01]{8}$/.test(part))) return null;
    return Number.parseInt(parts.join(""), 2) >>> 0;
  }
  const compact = trimmed.replace(/\s+/g, "");
  return /^[01]{32}$/.test(compact) ? Number.parseInt(compact, 2) >>> 0 : null;
}

export function formatIpv4(ip: number): string {
  const u = ip >>> 0;
  return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

function formatIpv4Hex(ip: number): string {
  return `0x${(ip >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;
}

function formatIpv4Binary(ip: number): string {
  const bits = (ip >>> 0).toString(2).padStart(32, "0");
  return `${bits.slice(0, 8)}.${bits.slice(8, 16)}.${bits.slice(16, 24)}.${bits.slice(24, 32)}`;
}

export function parsePrefix(input: string): number | null {
  const match = /^\s*\/?(\d{1,2})\s*$/.exec(input);
  if (!match) return null;
  const prefix = Number(match[1]);
  return Number.isInteger(prefix) && prefix >= 0 && prefix <= 32 ? prefix : null;
}

export function parseIpv4Cidr(input: string): { ip: number; prefix: number } | null {
  const slash = input.indexOf("/");
  if (slash === -1 || input.indexOf("/", slash + 1) !== -1) return null;
  const ip = parseIpv4(input.slice(0, slash));
  const prefix = parsePrefix(input.slice(slash + 1));
  return ip !== null && prefix !== null ? { ip, prefix } : null;
}

export function prefixToMask(prefix: number): number {
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new RangeError("Prefix must be an integer between 0 and 32");
  }
  return prefix === 0 ? 0 : (MAX_UINT32 << (32 - prefix)) >>> 0;
}

function maskToWildcard(mask: number): number {
  return ~mask >>> 0;
}

export function maskToPrefix(mask: number): number | null {
  const inv = ~mask >>> 0;
  if (((inv + 1) & inv) !== 0) return null;
  return inv === 0 ? 32 : Math.clz32(inv);
}

export function wildcardToPrefix(wildcard: number): number | null {
  return maskToPrefix(~wildcard >>> 0);
}

function usableHostsForPrefix(prefix: number): number {
  if (prefix === 32) return 1;
  if (prefix === 31) return 2;
  return 2 ** (32 - prefix) - 2;
}

export function prefixForRequiredHosts(requiredHosts: number): number | null {
  if (!Number.isInteger(requiredHosts) || requiredHosts < 1 || requiredHosts > MAX_USABLE_HOSTS) {
    return null;
  }
  for (let prefix = 32; prefix >= 0; prefix--) {
    if (usableHostsForPrefix(prefix) >= requiredHosts) return prefix;
  }
  return null;
}

function classifyIpv4(ip: number): { ipClass: Ipv4Class; scope: Ipv4Scope } {
  const first = (ip >>> 24) & 255;
  const second = (ip >>> 16) & 255;
  const ipClass: Ipv4Class =
    first < 128 ? "A" : first < 192 ? "B" : first < 224 ? "C" : first < 240 ? "D" : "E";

  let scope: Ipv4Scope = "public";
  if (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  ) {
    scope = "private";
  } else if (first === 100 && second >= 64 && second <= 127) {
    scope = "cgnat";
  } else if (first === 127) {
    scope = "loopback";
  } else if (first === 169 && second === 254) {
    scope = "link-local";
  } else if (first >= 224 && first <= 239) {
    scope = "multicast";
  } else if (first === 0 || first >= 240) {
    scope = "reserved";
  }
  return { ipClass, scope };
}

export function calculateMaskDetails(prefix: number): MaskDetails {
  const mask = prefixToMask(prefix);
  const wildcard = maskToWildcard(mask);
  return {
    prefix,
    mask,
    maskDotted: formatIpv4(mask),
    maskHex: formatIpv4Hex(mask),
    maskBinary: formatIpv4Binary(mask),
    wildcard,
    wildcardDotted: formatIpv4(wildcard),
    totalAddresses: 2 ** (32 - prefix),
    usableHosts: usableHostsForPrefix(prefix),
  };
}

export function calculateSubnet(ip: number, prefix: number): SubnetDetails {
  const details = calculateMaskDetails(prefix);
  const network = (ip & details.mask) >>> 0;
  const broadcast = (network | details.wildcard) >>> 0;
  const firstUsable = prefix >= 31 ? network : (network + 1) >>> 0;
  const lastUsable = prefix === 32 ? network : prefix === 31 ? broadcast : (broadcast - 1) >>> 0;
  const { ipClass, scope } = classifyIpv4(ip);
  const networkDotted = formatIpv4(network);
  return {
    ...details,
    ip: ip >>> 0,
    network,
    networkDotted,
    cidr: `${networkDotted}/${prefix}`,
    broadcast,
    broadcastDotted: formatIpv4(broadcast),
    firstUsable,
    firstUsableDotted: formatIpv4(firstUsable),
    lastUsable,
    lastUsableDotted: formatIpv4(lastUsable),
    ipClass,
    scope,
  };
}

export function planSubnetSplit(
  baseIp: number,
  basePrefix: number,
  mode: SubnetSplitMode,
  rawValue: number,
): SubnetSplitPlan | { readonly error: SubnetSplitError } {
  if (!Number.isInteger(rawValue) || rawValue < 1) return { error: "invalid-value" };
  const baseNetwork = (baseIp & prefixToMask(basePrefix)) >>> 0;

  let newPrefix: number;
  if (mode === "subnets") {
    const maxSubnets = 2 ** (32 - basePrefix);
    if (rawValue > maxSubnets) return { error: "too-many-subnets" };
    const extraBits = rawValue === 1 ? 0 : 32 - Math.clz32(rawValue - 1);
    newPrefix = basePrefix + extraBits;
  } else {
    const fitted = prefixForRequiredHosts(rawValue);
    if (fitted === null || fitted < basePrefix) return { error: "too-many-hosts" };
    newPrefix = fitted;
  }

  return {
    baseNetwork,
    basePrefix,
    newPrefix,
    maskDotted: formatIpv4(prefixToMask(newPrefix)),
    subnetCount: 2 ** (newPrefix - basePrefix),
    usablePerSubnet: usableHostsForPrefix(newPrefix),
    stride: 2 ** (32 - newPrefix),
  };
}

export function getSubnetSplitPage(
  plan: SubnetSplitPlan,
  page: number,
  pageSize: number,
): SubnetSplitRow[] {
  const safePage = Math.max(0, Math.trunc(page));
  const safeSize = Math.max(1, Math.min(100, Math.trunc(pageSize)));
  const start = safePage * safeSize;
  const end = Math.min(plan.subnetCount, start + safeSize);
  const rows: SubnetSplitRow[] = [];
  for (let i = start; i < end; i++) {
    const net = (plan.baseNetwork + i * plan.stride) >>> 0;
    const broadcast = (net + plan.stride - 1) >>> 0;
    const first = plan.newPrefix >= 31 ? net : (net + 1) >>> 0;
    const last =
      plan.newPrefix === 32 ? net : plan.newPrefix === 31 ? broadcast : (broadcast - 1) >>> 0;
    rows.push({
      index: i + 1,
      network: `${formatIpv4(net)}/${plan.newPrefix}`,
      usableRange:
        plan.newPrefix === 32 ? formatIpv4(first) : `${formatIpv4(first)} – ${formatIpv4(last)}`,
      broadcast: formatIpv4(broadcast),
    });
  }
  return rows;
}

export function convertIpv4Bases(input: string, format: Ipv4BaseFormat): Ipv4BaseValues | null {
  const parsers: Record<Ipv4BaseFormat, (value: string) => number | null> = {
    dotted: parseIpv4,
    integer: parseIpv4Integer,
    hex: parseIpv4Hex,
    binary: parseIpv4Binary,
  };
  const ip = parsers[format](input);
  if (ip === null) return null;
  return {
    ip,
    dotted: formatIpv4(ip),
    integer: String(ip),
    hex: formatIpv4Hex(ip),
    binary: formatIpv4Binary(ip),
  };
}
