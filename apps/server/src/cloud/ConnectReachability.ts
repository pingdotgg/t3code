import * as NodeNet from "node:net";

import {
  connectReachabilityHelpUrl,
  formatConnectReachable,
  type EnvironmentConnectReachability,
} from "@t3tools/contracts/environmentHttp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { readTailscaleExitNode, type TailscaleExitNode } from "@t3tools/tailscale";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { RuntimeConnectTunnel } from "../serverRuntimeState.ts";
import { saveUptime } from "./alwaysOn.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  decodeRuntimeConfig,
  RELAY_ISSUER_SECRET,
} from "./config.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";

// cloudflared finds the edge through the SRV record `_v2-origintunneld._tcp.argotunnel.com`,
// which names these two hosts on port 7844. QUIC and HTTP/2 both use that port.
const TUNNEL_EDGE_HOSTS = ["region1.v2.argotunnel.com", "region2.v2.argotunnel.com"];
const TUNNEL_EDGE_PORT = 7844;
const EDGE_CONNECT_TIMEOUT = Duration.seconds(5);
const ENDPOINT_REQUEST_TIMEOUT = Duration.seconds(10);
const ERROR_BODY_READ_TIMEOUT = Duration.seconds(2);
// An IP literal, so the answer does not come from this machine's DNS, over HTTPS because
// some networks intercept port 53.
const PUBLIC_DNS_OVER_HTTPS = "https://1.1.1.1/dns-query";
const PUBLIC_DNS_TIMEOUT = Duration.seconds(5);
// The relay publishes a new connector's address a few seconds after it connects. A local
// lookup before that leaves "not found" in this network's resolver for the zone's negative
// TTL (30 minutes). The wait ends because 1.1.1.1 can hold that stale answer too.
export const PUBLICATION_WAIT = Duration.seconds(10);
const PUBLICATION_POLL = Duration.seconds(1);
// cloudflared registers several connections within a few seconds; they are one change.
const READINESS_CHANGE_DEBOUNCE = Duration.seconds(3);
// Readiness changes miss failures and recoveries past cloudflared (DNS, origin, edge errors).
const RECHECK_INTERVAL = Duration.minutes(5);
const NETWORK_RECHECK_DELAY = Duration.seconds(15);
// cloudflared can keep reporting ready connections the edge already dropped, so its
// own readiness watch never restarts it. A 530 can also be brief, so restart only once it
// lasts, and wait longer after each restart that did not help.
const DEAD_CONNECTOR_RESTART_AFTER = Duration.minutes(2);
const DEAD_CONNECTOR_RESTART_AFTER_MAX = Duration.hours(1);
// The runtime restarts a connector that is not ready for this long, so one still
// unconnected by then is stuck, not starting.
const STALLED_CONNECTOR_AFTER = Duration.minutes(3);
// The relay trusts the DNS record it stored, so a lost one comes back only when the host asks.
// Public DNS can repeat a cached "not found" for 30 minutes after that.
const MISSING_DNS_RECOVER_AFTER = Duration.minutes(5);
const MISSING_DNS_RECOVER_AGAIN_AFTER = Duration.minutes(30);

export type EndpointProbe =
  | { readonly kind: "status"; readonly status: number; readonly cloudflareError?: string }
  | {
      readonly kind: "dns_failed";
      /** Whether public DNS has the name; absent when it could not be asked. */
      readonly existsPublicly?: boolean;
    }
  | { readonly kind: "timeout" | "network_error" | "network_unreachable" };

/** Everything one check learned. `null` means that step did not run. */
export interface ReachabilityFacts {
  readonly managedTunnelConfigured: boolean;
  readonly connector: ManagedEndpointRuntime.ConnectorFacts | null;
  readonly endpoint: EndpointProbe | null;
  readonly edgeReachable: boolean | null;
  /** Distinct errors from the edge hosts that did not connect. */
  readonly edgeErrors: ReadonlyArray<string>;
  readonly exitNode: TailscaleExitNode | null;
  /** The edge has been reachable without a tunnel connection for STALLED_CONNECTOR_AFTER. */
  readonly connectorStalled: boolean;
}

type Unreachable = Extract<EnvironmentConnectReachability, { status: "unreachable" }>;

function exitNodeHint(exitNode: TailscaleExitNode | null): string | null {
  if (!exitNode) return null;
  const name = exitNode.name ? ` "${exitNode.name}"` : "";
  return `Tailscale exit node${name} is on. Traffic to Cloudflare goes through it.`;
}

/** Turns what one check learned into the answer every surface shows. */
export function classifyReachability(
  facts: ReachabilityFacts,
  checkedAt: string,
): EnvironmentConnectReachability {
  const { connector, endpoint, exitNode } = facts;
  const fail = (
    cause: Unreachable["cause"],
    reason: string,
    fix: string,
    hint: string | null = null,
  ): Unreachable => ({ status: "unreachable", checkedAt, cause, reason, hint, fix });
  const restart = "Restart CabriCode. If it stays, run `cabricode connect` again.";

  if (!facts.managedTunnelConfigured) {
    // A running server reads the link `t3 connect` stores only at startup.
    return fail(
      "not_linked",
      "The server has not set up a CabriCode Cloud tunnel.",
      "Run `cabricode connect`, then restart CabriCode so it applies the link.",
    );
  }
  if (connector === null) {
    return fail(
      "connector_not_running",
      "The tunnel client is not running.",
      "Restart CabriCode. If it stays down, check the server log for relay client errors.",
    );
  }
  const status = endpoint?.kind === "status" ? endpoint.status : null;
  if (status === 200) {
    return {
      status: "reachable",
      checkedAt,
      readyConnections: connector.readyConnections,
      protocol: connector.protocol,
    };
  }
  const ownTunnel = ManagedEndpointRuntime.isTunnelClientPid(connector.pid);
  if (ownTunnel && connector.readyConnections === 0) {
    return fail(
      "connector_not_ready",
      "This machine is not connected to CabriCode Cloud.",
      "Wait a minute. If it stays, check the network and the server log.",
    );
  }
  if (ownTunnel && status === 530) {
    return fail(
      "no_connector",
      "CabriCode Cloud has no live connection from this machine for the tunnel.",
      restart,
    );
  }
  if (endpoint?.kind === "network_unreachable") {
    return fail(
      "timeout",
      "The network is unreachable from this machine.",
      "Wait for this machine to reconnect to the network.",
    );
  }
  // The edge test is TCP only. With QUIC connections up, a 502 from a working tunnel, or
  // DNS already failing, a failed TCP test would hide the real cause.
  if (
    facts.edgeReachable === false &&
    status !== 502 &&
    !(connector.readyConnections && connector.readyConnections > 0) &&
    endpoint?.kind !== "dns_failed"
  ) {
    return fail(
      "edge_unreachable",
      `The CabriCode server could not reach Cloudflare on TCP port ${TUNNEL_EDGE_PORT} (${facts.edgeErrors.join(", ")}).`,
      exitNode
        ? `tailscale set --exit-node=   (or allow outbound ${TUNNEL_EDGE_PORT} on that network)`
        : `Allow outbound TCP and UDP port ${TUNNEL_EDGE_PORT}, or turn off the VPN or firewall that blocks it.`,
      exitNodeHint(exitNode) ?? "A VPN, proxy, or firewall may block it.",
    );
  }
  if (status === 502) {
    return fail(
      "origin_unreachable",
      "The tunnel is up, but it cannot reach the CabriCode server on this machine.",
      "Restart CabriCode so the tunnel uses the port the server listens on.",
    );
  }
  if (facts.connectorStalled) {
    return fail(
      "connector_not_ready",
      `The CabriCode server reached Cloudflare on TCP port ${TUNNEL_EDGE_PORT}, but cloudflared has not connected for over 3 minutes.`,
      "Check relay-client.ndjson in CabriCode's logs folder. If it shows no error, check any antivirus or proxy that inspects TLS.",
      "Cloudflare may be rejecting the tunnel, or this machine may be stuck verifying Cloudflare's certificate.",
    );
  }
  if (endpoint === null || connector.readyConnections === 0) {
    return fail(
      "connector_not_ready",
      "cloudflared has not connected to Cloudflare yet.",
      "Wait a minute. If it stays, check the network and the server log.",
    );
  }
  const cloudflareError = endpoint.kind === "status" ? endpoint.cloudflareError : undefined;
  // Cloudflare answers 530 with error 1033 when the tunnel has no live connector. Other
  // codes, such as 1016 for a broken DNS record, are not fixed by restarting cloudflared.
  if (status === 530 && (cloudflareError === undefined || cloudflareError === "1033")) {
    return fail(
      "no_connector",
      "Cloudflare has no live connection from this machine for the tunnel.",
      restart,
    );
  }
  if (status === 530 && cloudflareError === "1016") {
    return fail(
      "dns_failed",
      "The CabriCode Cloud address no longer points to this machine's tunnel (Cloudflare error 1016). CabriCode Cloud may have removed this environment.",
      "Link this environment again. Turn CabriCode Cloud off and on in Settings > Sharing & access, or run `cabricode connect link` and then restart CabriCode.",
    );
  }
  if (status !== null) {
    const code = cloudflareError === undefined ? "" : ` (Cloudflare error ${cloudflareError})`;
    return fail(
      "unexpected_response",
      `The CabriCode Cloud address answered with HTTP ${status}${code}.`,
      restart,
    );
  }
  if (endpoint.kind === "dns_failed") {
    // A lookup made before the relay published the record leaves a cached "not found"
    // for the zone's negative TTL (30 minutes).
    if (endpoint.existsPublicly === true) {
      return fail(
        "dns_failed",
        "The CabriCode Cloud address resolves in public DNS, but this network's DNS still has an old cached answer that it does not exist.",
        "Wait. The cached answer usually clears within about 30 minutes.",
        exitNodeHint(exitNode),
      );
    }
    if (endpoint.existsPublicly === false) {
      return fail(
        "dns_failed",
        "The CabriCode Cloud address is missing from public DNS.",
        "Wait. CabriCode asks CabriCode Cloud to publish it again after 5 minutes, and it can take 30 more to appear. If it stays, turn CabriCode Cloud off and on in Settings.",
      );
    }
    return fail(
      "dns_failed",
      "The CabriCode Cloud address does not resolve from this machine.",
      "Check the DNS settings on this machine or its VPN.",
      exitNodeHint(exitNode),
    );
  }
  return fail(
    "timeout",
    "The CabriCode Cloud address did not answer from this machine.",
    "Check the network, VPN, or proxy on this machine.",
    exitNodeHint(exitNode),
  );
}

/** When the current run of checks that reached the edge but found no tunnel connection began. */
function nextNotConnectedSince(
  { managedTunnelConfigured, connector, endpoint, edgeReachable }: ReachabilityFacts,
  connectedOrConfiguredAt: number,
  previous: number | null,
  now: number,
): number | null {
  // A stuck connector is restarted every few minutes; that does not end the run.
  if (connector === null) return managedTunnelConfigured ? previous : null;
  const answered = endpoint?.kind === "status" && endpoint.status !== 530;
  if ((connector.readyConnections ?? 0) > 0 || edgeReachable !== true || answered) return null;
  if (previous !== null && previous >= connectedOrConfiguredAt) return previous;
  // An unknown count can continue a run but not begin one.
  return connector.readyConnections === 0 ? now : null;
}

/** The loud diagnosis the CLI prints and the server logs. */
export function formatReachabilityFailure(result: Unreachable): string {
  return [
    "✕ CabriCode Cloud is NOT reachable from other devices",
    `  ${result.reason}`,
    ...(result.hint ? [`  ${result.hint}`] : []),
    `  Fix: ${result.fix}`,
    `  More info: ${connectReachabilityHelpUrl(result.cause)}`,
  ].join("\n");
}

/** The code of a failed name lookup, or null. getaddrinfo reports more than the DNS codes, such as EBUSY. */
function dnsLookupErrorCode(error: unknown): string | null {
  let current = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth++) {
    const code = "code" in current && typeof current.code === "string" ? current.code : "";
    if (("syscall" in current && current.syscall === "getaddrinfo") || DNS_ERROR_CODES.has(code)) {
      return code;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return null;
}

function networkUnreachable(error: unknown, depth = 0): boolean {
  if (depth >= 6 || typeof error !== "object" || error === null) return false;
  // A dual-stack connect fails with every address it tried, under the first one's code.
  if (error instanceof AggregateError) {
    return (
      error.errors.length > 0 &&
      error.errors.every((attempt) => networkUnreachable(attempt, depth + 1))
    );
  }
  if ("code" in error && error.code === "ENETUNREACH") return true;
  return "cause" in error && networkUnreachable(error.cause, depth + 1);
}

const DNS_ERROR_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME"]);
// Answers that the name does not exist, which a resolver may have cached. EAI_AGAIN means
// the resolver did not answer. glibc behind systemd-resolved can report NXDOMAIN as EBUSY.
const NOT_FOUND_CODES = new Set(["ENOTFOUND", "EAI_NONAME", "EBUSY"]);

const DnsJsonAnswer = Schema.Struct({ Status: Schema.Number });

/** `true` when connected, otherwise why it failed. */
type TcpResult = true | ReadonlyArray<string>;

const canOpenTcp = (host: string, port: number) =>
  Effect.callback<TcpResult>((resume) => {
    const socket = NodeNet.connect({ host, port });
    const finish = (result: TcpResult) => {
      socket.destroy();
      resume(Effect.succeed(result));
    };
    socket.setTimeout(Duration.toMillis(EDGE_CONNECT_TIMEOUT), () => finish(["probe timed out"]));
    socket.once("connect", () => finish(true));
    socket.once("error", (error) => {
      // Node tries every address of a host and reports the failures together.
      const errors: ReadonlyArray<NodeJS.ErrnoException> =
        error instanceof AggregateError && error.errors.length > 0 ? error.errors : [error];
      finish(errors.map(({ code }) => code ?? "UNKNOWN"));
    });
    return Effect.sync(() => socket.destroy());
  });

export const TcpConnector = Context.Reference<
  (host: string, port: number) => Effect.Effect<TcpResult>
>("t3/cloud/ConnectReachability/TcpConnector", {
  defaultValue: () => canOpenTcp,
});

const isRuntimeConnectTunnel = Schema.is(RuntimeConnectTunnel);

/** Turning T3 Connect off and on stores the same config again but starts a new connector. */
export interface CheckedTunnel {
  readonly configured: boolean;
  readonly connectorPid: number | null;
}

export class ConnectReachability extends Context.Service<
  ConnectReachability,
  {
    /** Runs a check now. The server also runs one when the tunnel's readiness changes. */
    readonly check: Effect.Effect<EnvironmentConnectReachability>;
    readonly tunnelChanges: Stream.Stream<typeof RuntimeConnectTunnel.Type | null>;
    /** The last result, if it still describes the tunnel the caller sees now. */
    readonly latest: (
      tunnel: CheckedTunnel,
    ) => Effect.Effect<Option.Option<EnvironmentConnectReachability>>;
  }
>()("t3/cloud/ConnectReachability") {}

/** CabriCode Cloud serves tunnel hostnames on its own scheme and port, which can be custom. */
export const cabriCodeTunnelOrigin = Effect.fn("ConnectReachability.cabriCodeTunnelOrigin")(
  function* (secrets: ServerSecretStore.ServerSecretStore["Service"], hostname: string) {
    const url = new URL(`https://${hostname}`);
    const issuer = yield* secrets
      .get(RELAY_ISSUER_SECRET)
      .pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()));
    const cloud = Option.isSome(issuer) ? URL.parse(new TextDecoder().decode(issuer.value)) : null;
    if (cloud !== null) {
      url.protocol = cloud.protocol;
      url.port = cloud.port;
    }
    return url.origin;
  },
);

const make = Effect.gen(function* () {
  const runtime = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = yield* HttpClient.HttpClient;
  const openTcp = yield* TcpConnector;
  // `order` ranks checks by start, so a slow older one cannot replace a newer result.
  const latestRef = yield* SubscriptionRef.make(
    Option.none<{
      readonly order: number;
      readonly tunnel: CheckedTunnel;
      readonly hostname: string | null;
      readonly result: EnvironmentConnectReachability;
      readonly notConnectedSince: number | null;
      /** Whether the tunnel connected, or was set up again, since this check began. */
      readonly tunnelChanged: Effect.Effect<boolean>;
    }>(),
  );
  const checkCounter = yield* Ref.make(0);
  const publicationRef = yield* Ref.make<{ readonly pid: number; readonly until: number } | null>(
    null,
  );
  // Checks update this as they finish, even when a newer check already did. A dead streak
  // or a restart backoff that began before a healthy check no longer counts.
  const lastHealthyOrder = yield* Ref.make(0);
  const deadConnectorRef = yield* SynchronizedRef.make<{
    readonly streak: {
      readonly pid: number;
      readonly since: number;
      readonly order: number;
    } | null;
    readonly restartAfterMillis: number;
    readonly restartOrder: number;
  }>({
    streak: null,
    restartAfterMillis: Duration.toMillis(DEAD_CONNECTOR_RESTART_AFTER),
    restartOrder: 0,
  });
  const missingDnsRef = yield* Ref.make<{ readonly pid: number; readonly since: number } | null>(
    null,
  );
  const missingDnsAskedAtRef = yield* Ref.make(Number.NEGATIVE_INFINITY);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostPlatform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const scope = yield* Scope.Scope;
  // Looks up the command readTailscaleExitNode runs, so a machine without Tailscale does not
  // log a failed spawn on every unreachable check.
  const hasTailscaleCli = Effect.promise(async () => {
    const command = hostPlatform === "win32" ? "tailscale.exe" : "tailscale";
    try {
      return (await resolveExecutable(command, hostPlatform, hostEnv)) !== undefined;
    } catch {
      return false;
    }
  });
  const readExitNode = Effect.flatMap(hasTailscaleCli, (available) =>
    available
      ? readTailscaleExitNode.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.Platform, hostPlatform),
          Effect.orElseSucceed(() => null),
        )
      : Effect.succeed(null),
  );

  // DNS JSON status 0 is NOERROR (the name exists, even with no A record) and 3 is NXDOMAIN.
  const existsInPublicDns = Effect.fn("ConnectReachability.existsInPublicDns")(
    function* (hostname: string) {
      const response = yield* httpClient.get(PUBLIC_DNS_OVER_HTTPS, {
        urlParams: { name: hostname, type: "A" },
        headers: { accept: "application/dns-json" },
      });
      const { Status } = yield* HttpClientResponse.schemaBodyJson(DnsJsonAnswer)(response);
      return Status === 0 ? true : Status === 3 ? false : null;
    },
    Effect.scoped,
    Effect.timeoutOption(PUBLIC_DNS_TIMEOUT),
    Effect.map(Option.getOrNull),
    Effect.orElseSucceed(() => null),
  );

  // Every check of one connector waits for the same deadline, then looks the address up.
  const awaitPublication = Effect.fn("ConnectReachability.awaitPublication")(function* (
    pid: number,
    hostname: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const until = yield* Ref.modify(publicationRef, (current) => {
      const next =
        current?.pid === pid ? current : { pid, until: now + Duration.toMillis(PUBLICATION_WAIT) };
      return [next.until, next];
    });
    if (now >= until) return;
    const published = Effect.gen(function* () {
      while ((yield* existsInPublicDns(hostname)) === false) {
        yield* Effect.sleep(PUBLICATION_POLL);
      }
    });
    // The deadline also cuts off a slow answer, so a check never waits past it.
    yield* Effect.timeoutOption(published, Duration.millis(until - now));
  });

  // Tunnel hostnames of CabriCode Cloud share one wildcard record, so there is nothing to publish,
  // and no reason to name a self-hosted domain to a public resolver.
  const probeEndpoint = Effect.fn("ConnectReachability.probeEndpoint")(
    function* (hostname: string, pid: number) {
      if (!ManagedEndpointRuntime.isTunnelClientPid(pid)) yield* awaitPublication(pid, hostname);
      // Like the relay's health check, a redirect is the endpoint's answer, never followed.
      const origin = ManagedEndpointRuntime.isTunnelClientPid(pid)
        ? yield* cabriCodeTunnelOrigin(secrets, hostname)
        : `https://${hostname}`;
      const response = yield* httpClient
        .get(`${origin}/.well-known/t3/environment`, { acceptJson: true })
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.timeoutOption(ENDPOINT_REQUEST_TIMEOUT),
        );
      if (Option.isNone(response)) return { kind: "timeout" } satisfies EndpointProbe;
      const { status } = response.value;
      if (status !== 530) return { kind: "status", status } satisfies EndpointProbe;
      // Cloudflare's error page is HTML unless the client accepts JSON, which carries
      // `"error_code":1033`. Clients that send no User-Agent get `error code: 1033`.
      const body = yield* response.value.text.pipe(
        Effect.timeoutOption(ERROR_BODY_READ_TIMEOUT),
        Effect.orElseSucceed(() => Option.none<string>()),
      );
      const code = /error[_ ]code"?:\s*(\d{4})/i.exec(Option.getOrElse(body, () => ""))?.[1];
      return (
        code === undefined
          ? { kind: "status", status }
          : { kind: "status", status, cloudflareError: code }
      ) satisfies EndpointProbe;
    },
    Effect.scoped,
    (effect, hostname, pid) =>
      effect.pipe(
        Effect.catch((error) => {
          if (networkUnreachable(error))
            return Effect.succeed<EndpointProbe>({ kind: "network_unreachable" });
          const code = dnsLookupErrorCode(error);
          if (code === null) return Effect.succeed<EndpointProbe>({ kind: "network_error" });
          if (!NOT_FOUND_CODES.has(code) || ManagedEndpointRuntime.isTunnelClientPid(pid))
            return Effect.succeed<EndpointProbe>({ kind: "dns_failed" });
          return existsInPublicDns(hostname).pipe(
            Effect.map((existsPublicly): EndpointProbe =>
              existsPublicly === null
                ? { kind: "dns_failed" }
                : { kind: "dns_failed", existsPublicly },
            ),
          );
        }),
      ),
  );

  const gatherFacts = Effect.gen(function* () {
    const managedTunnelConfigured = Option.isSome(
      yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG).pipe(Effect.orElseSucceed(Option.none)),
    );
    const connector = managedTunnelConfigured ? yield* runtime.inspectConnector : null;
    const endpoint =
      connector?.hostname && connector.readyConnections !== 0
        ? yield* probeEndpoint(connector.hostname, connector.pid)
        : null;
    const facts: ReachabilityFacts = {
      managedTunnelConfigured,
      connector,
      endpoint,
      edgeReachable: null,
      edgeErrors: [],
      exitNode: null,
      connectorStalled: false,
    };
    if (
      connector === null ||
      endpoint?.kind === "network_unreachable" ||
      (endpoint?.kind === "status" && endpoint.status === 200)
    ) {
      return facts;
    }
    // Run only the probes classifyReachability can use for this endpoint result.
    const status = endpoint?.kind === "status" ? endpoint.status : null;
    const needsEdgeProbe =
      !ManagedEndpointRuntime.isTunnelClientPid(connector.pid) &&
      status !== 502 &&
      (connector.readyConnections ?? 0) === 0 &&
      endpoint?.kind !== "dns_failed";
    const endpointUsesExitNode =
      endpoint?.kind === "timeout" ||
      endpoint?.kind === "network_error" ||
      (endpoint?.kind === "dns_failed" && endpoint.existsPublicly !== false);
    const probeEdge = Effect.forEach(TUNNEL_EDGE_HOSTS, (host) => openTcp(host, TUNNEL_EDGE_PORT), {
      concurrency: "unbounded",
    });
    const [edgeResults, exitNode] = yield* Effect.all(
      [
        needsEdgeProbe ? probeEdge : Effect.succeed(null),
        endpointUsesExitNode ? readExitNode : Effect.succeed(null),
      ],
      { concurrency: 2 },
    );
    const edgeReachable = edgeResults && edgeResults.includes(true);
    return {
      ...facts,
      edgeReachable,
      edgeErrors: [
        ...new Set(edgeResults?.flatMap((result) => (result === true ? [] : result))),
      ].sort(),
      // An unreachable edge names the exit node in its fix.
      exitNode: endpointUsesExitNode || edgeReachable !== false ? exitNode : yield* readExitNode,
    };
  });

  const isLatest = (order: number) =>
    SubscriptionRef.get(latestRef).pipe(
      Effect.map((latest) => Option.isNone(latest) || latest.value.order <= order),
    );

  // Runs inside the check span; the runtime restart has its own. Returns the streak a dead
  // connector just started and when to confirm it.
  const restartDeadConnector = Effect.fnUntraced(function* (
    dead: ManagedEndpointRuntime.ConnectorFacts | null,
    order: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* SynchronizedRef.modifyEffect(deadConnectorRef, (current) =>
      Effect.gen(function* () {
        const healthy = yield* Ref.get(lastHealthyOrder);
        const state = {
          streak: current.streak && current.streak.order > healthy ? current.streak : null,
          restartAfterMillis:
            current.restartOrder > healthy
              ? current.restartAfterMillis
              : Duration.toMillis(DEAD_CONNECTOR_RESTART_AFTER),
          restartOrder: current.restartOrder,
        };
        if (!(yield* isLatest(order))) return [null, state] as const;
        if (dead === null) return [null, { ...state, streak: null }] as const;
        if (state.streak?.pid !== dead.pid) {
          const started = { ...state, streak: { pid: dead.pid, since: now, order } };
          return [{ order, after: Duration.millis(state.restartAfterMillis) }, started] as const;
        }
        if (now - state.streak.since < state.restartAfterMillis) return [null, state] as const;
        // Checks can invalidate the streak while this request waits for the runtime's lock.
        const streakOrder = state.streak.order;
        const stillDead = Effect.gen(function* () {
          if (!(yield* isLatest(order))) return false;
          return (yield* Ref.get(lastHealthyOrder)) < streakOrder;
        });
        if (!(yield* runtime.restartConnector(dead.pid, stillDead))) {
          return [null, state] as const;
        }
        const restarted = {
          streak: null,
          restartAfterMillis: Math.min(
            state.restartAfterMillis * 2,
            Duration.toMillis(DEAD_CONNECTOR_RESTART_AFTER_MAX),
          ),
          restartOrder: order,
        };
        return [null, restarted] as const;
      }),
    );
  });

  const recoverMissingDns = Effect.fnUntraced(function* ({
    connector,
    endpoint,
  }: ReachabilityFacts) {
    const missing =
      endpoint?.kind === "dns_failed" &&
      endpoint.existsPublicly === false &&
      (connector?.readyConnections ?? 0) > 0;
    if (connector === null || !missing) return yield* Ref.set(missingDnsRef, null);
    const { pid } = connector;
    const now = yield* Clock.currentTimeMillis;
    const since = yield* Ref.modify(missingDnsRef, (current) => {
      const streak = current?.pid === pid ? current : { pid, since: now };
      return [streak.since, streak];
    });
    const askedAt = yield* Ref.get(missingDnsAskedAtRef);
    if (
      now - since < Duration.toMillis(MISSING_DNS_RECOVER_AFTER) ||
      now - askedAt < Duration.toMillis(MISSING_DNS_RECOVER_AGAIN_AFTER)
    ) {
      return;
    }
    const [stored, revoked] = yield* Effect.all([
      secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.get(CLOUD_LINK_REVOKED),
    ]).pipe(Effect.orElseSucceed(() => [Option.none(), Option.none()] as const));
    const config = Option.flatMap(stored, (bytes) =>
      decodeRuntimeConfig(new TextDecoder().decode(bytes)),
    );
    // An unlink also removes the record.
    if (Option.isNone(config) || Option.isSome(revoked)) return;
    // Concurrent checks can both be due; only one asks.
    const claimed = yield* Ref.modify(missingDnsAskedAtRef, (last) =>
      last === askedAt ? [true, now] : [false, last],
    );
    if (claimed) yield* runtime.requestRecovery(config.value, { dnsMissing: true });
  });

  const runCheck = Effect.fn("ConnectReachability.check")(function* (
    retryNetwork: boolean,
  ): Effect.fn.Return<EnvironmentConnectReachability> {
    const order = yield* Ref.updateAndGet(checkCounter, (count) => count + 1);
    const facts = yield* gatherFacts;
    const tunnel: CheckedTunnel = {
      configured: facts.managedTunnelConfigured,
      connectorPid: facts.connector?.pid ?? null,
    };
    const hostname = facts.connector?.hostname ?? null;
    const now = yield* DateTime.now;
    // The tunnel can connect and drop again while the probes above wait.
    const connectedOrConfiguredAt = facts.connector
      ? yield* facts.connector.connectedOrConfiguredAt
      : 0;
    const { previous, result } = yield* SubscriptionRef.modify(latestRef, (current) => {
      const nowMillis = DateTime.toEpochMillis(now);
      const last = Option.getOrNull(current);
      const since = nextNotConnectedSince(
        facts,
        connectedOrConfiguredAt,
        last?.notConnectedSince ?? null,
        nowMillis,
      );
      const connectorStalled =
        since !== null && nowMillis - since >= Duration.toMillis(STALLED_CONNECTOR_AFTER);
      const result = classifyReachability({ ...facts, connectorStalled }, DateTime.formatIso(now));
      const superseded = last !== null && last.order > order;
      return [
        { previous: superseded ? null : current, result },
        superseded
          ? current
          : Option.some({
              order,
              tunnel,
              result,
              hostname,
              notConnectedSince: since,
              tunnelChanged: facts.connector?.tunnelChanged ?? Effect.succeed(true),
            }),
      ];
    });
    if (result.status === "reachable") {
      yield* Ref.update(lastHealthyOrder, (healthy) => Math.max(healthy, order));
    }
    // Without T3 Connect nothing measures reachability, so a running server counts. A machine
    // that sleeps runs no check, and that leaves the gap.
    if (result.status === "reachable" || result.cause === "not_linked") {
      yield* saveUptime(secrets);
    }
    if (previous === null) return result;
    yield* recoverMissingDns(facts);
    const dead =
      result.status === "unreachable" &&
      result.cause === "no_connector" &&
      (facts.connector?.readyConnections ?? 0) > 0
        ? facts.connector
        : null;
    const started = yield* restartDeadConnector(dead, order);
    // Nothing else would look again until the next periodic check.
    if (started !== null) {
      const confirm = SynchronizedRef.get(deadConnectorRef).pipe(
        Effect.flatMap(({ streak }) =>
          streak?.order === started.order ? Effect.suspend(() => check) : Effect.void,
        ),
      );
      yield* Effect.sleep(started.after).pipe(Effect.andThen(confirm), Effect.forkIn(scope));
    }
    // The edge can catch up after registration, or the route can return after wake,
    // without cloudflared ever changing readiness.
    if (retryNetwork && (dead !== null || facts.endpoint?.kind === "network_unreachable")) {
      yield* Effect.sleep(NETWORK_RECHECK_DELAY).pipe(
        Effect.andThen(Ref.get(checkCounter)),
        Effect.flatMap((latest) => (latest === order ? runCheck(false) : Effect.void)),
        Effect.forkIn(scope),
      );
    }
    const changed = Option.match(previous, {
      onNone: () => true,
      onSome: ({ result: last }) =>
        last.status !== result.status ||
        (last.status === "unreachable" &&
          result.status === "unreachable" &&
          (last.cause !== result.cause ||
            (result.cause === "connector_not_ready" && last.reason !== result.reason))),
    });
    if (!changed || (result.status === "unreachable" && result.cause === "not_linked")) {
      return result;
    }
    if (result.status === "unreachable") {
      // A connector that has not connected yet is usually still starting; the
      // runtime restarts it, and an unreachable edge is reported as its own cause.
      const log = result.cause === "connector_not_ready" ? Effect.logWarning : Effect.logError;
      yield* log(`\n${formatReachabilityFailure(result)}`).pipe(
        Effect.annotateLogs({ cause: result.cause }),
      );
    } else {
      yield* Effect.logInfo(
        `CabriCode Cloud is reachable from other devices. ${formatConnectReachable(result)}`,
      );
    }
    return result;
  });
  const check = runCheck(true);

  yield* runtime.readinessChanged.pipe(
    Stream.debounce(READINESS_CHANGE_DEBOUNCE),
    Stream.runForEach(() => check),
    Effect.forkScoped,
  );
  yield* Effect.sleep(RECHECK_INTERVAL).pipe(
    Effect.andThen(check),
    Effect.forever,
    Effect.forkScoped,
  );

  return ConnectReachability.of({
    check,
    tunnelChanges: SubscriptionRef.changes(latestRef).pipe(
      Stream.map((latest) => {
        if (Option.isNone(latest)) return null;
        const { tunnel, hostname, result } = latest.value;
        const address = {
          // Readers ask whether this process lives; the in-process tunnel client's is this server.
          pid: ManagedEndpointRuntime.isTunnelClientPid(tunnel.connectorPid)
            ? process.pid
            : tunnel.connectorPid,
          hostname,
          unreachable: result.status === "unreachable",
        };
        return isRuntimeConnectTunnel(address) ? address : null;
      }),
    ),
    latest: Effect.fn("ConnectReachability.latest")(function* (tunnel) {
      const latest = Option.getOrNull(yield* SubscriptionRef.get(latestRef));
      if (latest === null || latest.tunnel.configured !== tunnel.configured) return Option.none();
      if (latest.tunnel.connectorPid === tunnel.connectorPid) return Option.some(latest.result);
      // The runtime keeps restarting a connector that cannot connect. A new process alone does
      // not fix what the check found.
      return latest.result.status === "unreachable" && !(yield* latest.tunnelChanged)
        ? Option.some(latest.result)
        : Option.none();
    }),
  });
});

export const layer = Layer.effect(ConnectReachability, make);
