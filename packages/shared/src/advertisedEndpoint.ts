import type {
  AdvertisedEndpoint,
  AdvertisedEndpointHostedHttpsCompatibility,
  AdvertisedEndpointProvider,
  AdvertisedEndpointReachability,
  AdvertisedEndpointSource,
  AdvertisedEndpointStatus,
} from "@t3tools/contracts";
import { parseY3ConnectPath, parseY3ConnectUrl } from "@t3tools/contracts/y3Connect";

// URL inputs can be pasted from these routes; an arbitrary suffix is not a public base URL.
const SCOPED_ENDPOINT_ROUTE =
  /^\/(?:api|oauth|\.well-known|threads|assets|guest|mcp)(?:\/|$)|^\/(?:pair|connect-agent|approve-agent|ws)\/?$/u;

function readEndpointUrl(value: string) {
  const { url, path } = parseY3ConnectUrl(value);
  if (
    path.kind === "invalid" ||
    (path.kind === "scoped" &&
      path.relativePath !== "/" &&
      !SCOPED_ENDPOINT_ROUTE.test(path.relativePath))
  ) {
    throw new TypeError("Invalid Y3 Connect endpoint path.");
  }
  return { url, basePath: path.basePath };
}

export interface CreateAdvertisedEndpointInput {
  readonly id: string;
  readonly label: string;
  readonly provider: AdvertisedEndpointProvider;
  readonly httpBaseUrl: string;
  readonly reachability: AdvertisedEndpointReachability;
  readonly hostedHttpsCompatibility?: AdvertisedEndpointHostedHttpsCompatibility;
  readonly source: AdvertisedEndpointSource;
  readonly status?: AdvertisedEndpointStatus;
  readonly isDefault?: boolean;
  readonly description?: string;
}

export function normalizeHttpBaseUrl(rawValue: string): string {
  const { url, basePath } = readEndpointUrl(rawValue);
  if (url.protocol === "ws:") {
    url.protocol = "http:";
  } else if (url.protocol === "wss:") {
    url.protocol = "https:";
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Endpoint must use HTTP or HTTPS. Received ${url.protocol}`);
  }

  url.pathname = basePath || "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function deriveWsBaseUrl(httpBaseUrl: string): string {
  const url = new URL(normalizeHttpBaseUrl(httpBaseUrl));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (url.pathname !== "/") url.pathname += "/ws";
  return url.toString();
}

export function environmentEndpointUrl(httpBaseUrl: string, pathname: string): string {
  const { url, basePath } = readEndpointUrl(httpBaseUrl);
  const endpointPath = `${basePath}${pathname.startsWith("/") ? "" : "/"}${pathname}`;
  if (basePath && parseY3ConnectPath(endpointPath).kind !== "scoped") {
    throw new TypeError("Invalid Y3 Connect endpoint path.");
  }
  url.pathname = endpointPath;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function classifyHostedHttpsCompatibility(
  httpBaseUrl: string,
  fallback: AdvertisedEndpointHostedHttpsCompatibility = "unknown",
): AdvertisedEndpointHostedHttpsCompatibility {
  const url = new URL(normalizeHttpBaseUrl(httpBaseUrl));
  if (url.protocol === "http:") {
    return "mixed-content-blocked";
  }
  return fallback === "mixed-content-blocked" ? "unknown" : fallback;
}

export function createAdvertisedEndpoint(input: CreateAdvertisedEndpointInput): AdvertisedEndpoint {
  const httpBaseUrl = normalizeHttpBaseUrl(input.httpBaseUrl);
  return {
    id: input.id,
    label: input.label,
    provider: input.provider,
    httpBaseUrl,
    wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
    reachability: input.reachability,
    compatibility: {
      hostedHttpsApp:
        input.hostedHttpsCompatibility ?? classifyHostedHttpsCompatibility(httpBaseUrl),
      desktopApp: "compatible",
    },
    source: input.source,
    status: input.status ?? "available",
    ...(input.isDefault === undefined ? {} : { isDefault: input.isDefault }),
    ...(input.description === undefined ? {} : { description: input.description }),
  };
}
