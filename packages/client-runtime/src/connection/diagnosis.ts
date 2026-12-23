import {
  AGENTVELA_CONNECT_NAME,
  t3ConnectTroubleshootingUrl,
  type T3ConnectTroubleshootingSection,
} from "@t3tools/contracts";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";

import type {
  ConnectionAttemptError,
  ConnectionFailureCause,
  ConnectionHop,
  SupervisorConnectionState,
} from "./model.ts";
import { presentConnectionState } from "./presentation.ts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export type ConnectionHopResult = "ok" | "failed" | "unchecked";

export interface ConnectionDiagnosisHop {
  readonly hop: ConnectionHop;
  readonly label: string;
  readonly result: ConnectionHopResult;
}

export interface ConnectionDiagnosis {
  /** Names the part that failed, e.g. "Mac mini's tunnel is offline". */
  readonly headline: string;
  readonly retryAttempt: number | null;
  readonly hops: ReadonlyArray<ConnectionDiagnosisHop>;
  readonly steps: ReadonlyArray<string>;
  readonly facts: ReadonlyArray<readonly [label: string, value: string]>;
  /** The troubleshooting guide section for this failure. Null for direct routes, except a missing AgentVela Connect sign-in. */
  readonly moreInfoUrl: string | null;
}

export interface ConnectionDiagnosisInput {
  readonly hostLabel: string;
  readonly state: SupervisorConnectionState;
  /** The environment's usual route, used when the failure does not name one. */
  readonly via: "relay" | "direct";
  /** The relay's last health check, which can name a cause before any connect attempt. */
  readonly relayStatus?: Pick<
    RelayEnvironmentStatusResponse,
    "status" | "endpointFailure" | "endpointStatus" | "offlineReason"
  > | null;
  readonly clientVersion?: string | undefined;
  readonly serverVersion?: string | null | undefined;
}

interface Located {
  readonly hop: ConnectionHop;
  readonly cause:
    | ConnectionFailureCause
    | "offline"
    | "outdated"
    | "released"
    | "session_pending"
    | null;
  /** The failure named no hop, so the hops before this one were never probed. */
  readonly guessed?: true;
}

const NOT_ANSWERING: ReadonlySet<ConnectionFailureCause> = new Set([
  "origin_unreachable",
  "invalid_response",
]);

function locate(input: ConnectionDiagnosisInput): Located | null {
  const failure = input.state.lastFailure;
  if (input.state.network === "offline" || input.state.phase === "offline") {
    return { hop: "device", cause: "offline" };
  }
  if (failure?._tag === "ConnectionBlockedError" && failure.serverUpdateRequired) {
    return { hop: "server", cause: "outdated" };
  }
  if (failure?.reason === "session-pending" && failure.failureCause === undefined) {
    return { hop: "device", cause: "session_pending" };
  }
  if (failure?.hop !== undefined) {
    return { hop: failure.hop, cause: failure.failureCause ?? null };
  }
  if (failure !== null) {
    const unreachable =
      failure.reason === "network" ||
      failure.reason === "timeout" ||
      failure.reason === "transport";
    const via = failure.via ?? input.via;
    return {
      hop: unreachable && via === "relay" ? "tunnel" : "server",
      cause: null,
      guessed: true,
    };
  }
  const status = input.relayStatus;
  if (status?.status !== "offline") return null;
  if (status.offlineReason === "tunnel_released") return { hop: "tunnel", cause: "released" };
  const cause = status.endpointFailure ?? null;
  return { hop: cause !== null && NOT_ANSWERING.has(cause) ? "server" : "tunnel", cause };
}

function headline(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  resolve: MFunctionType,
): string {
  switch (located.cause) {
    case "offline":
      return resolve(msg("This device is offline"));
    case "session_pending":
      return resolve(msg("This device is still loading its AgentVela Connect sign-in"));
    case "sign_in_missing":
      return resolve(msg("This device's AgentVela Connect sign-in did not load"));
    case "approval_pending":
      return resolve(msg("{host} is waiting for someone to approve this device", { host }));
    case "outdated":
      return resolve(msg("{host} runs an older AgentVela", { host }));
    case "clock_skew":
      return resolve(msg("This device's clock is off"));
    case "session_expired":
      return resolve(msg("This device's session on {host} expired", { host }));
    case "session_revoked":
      return resolve(msg("This device's access to {host} was revoked", { host }));
    case "missing_credential":
      return resolve(msg("AgentVela on {host} did not receive this device's sign-in", { host }));
    case "dpop_proof_rejected":
      return located.hop === "relay"
        ? resolve(msg("AgentVela Connect rejected this device's sign-in proof"))
        : resolve(msg("AgentVela on {host} rejected this device's sign-in proof", { host }));
    case "not_linked":
      return resolve(msg("{host} is not linked to your AgentVela Connect account", { host }));
    case "relay_error":
      return resolve(msg("The AgentVela Connect server returned an error"));
    case "server_error":
      return resolve(msg("AgentVela on {host} returned an error", { host }));
    case "tunnel_pending":
      return resolve(msg("{host}'s tunnel is still being set up", { host }));
    case "tunnel_not_enabled":
      return resolve(msg("AgentVela Connect is not turned on for {host}", { host }));
    case "released":
    case "tunnel_down":
      return resolve(msg("{host}'s tunnel is offline", { host }));
    case "origin_unreachable":
      return resolve(msg("Tunnel works, but AgentVela on {host} did not answer", { host }));
    case "invalid_response":
      return resolve(msg("AgentVela on {host} sent an unexpected answer", { host }));
    case "dns":
      return resolve(msg("{host}'s tunnel address did not resolve", { host }));
    case "tls":
      return resolve(msg("Secure connection to {host}'s tunnel failed", { host }));
    case "refused":
      return resolve(msg("{host}'s tunnel refused the connection", { host }));
    case "timeout":
      return resolve(msg("{host} did not answer in time", { host }));
    case "unknown":
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return resolve(msg("This device could not prepare the connection"));
    case "relay":
      return failure?.reason === "authentication"
        ? resolve(msg("The AgentVela Connect server did not accept this device's sign-in"))
        : resolve(msg("This device can't reach the AgentVela Connect server"));
    case "tunnel":
      // The relay already reached the host when this device fails on its own.
      return failure?.reason === "network" ||
        failure?.reason === "transport" ||
        failure?.reason === "timeout"
        ? resolve(msg("This device can't reach {host}'s tunnel", { host }))
        : resolve(msg("The AgentVela Connect server could not reach {host}'s tunnel", { host }));
    case "server":
      if (failure?.reason === "permission") {
        return resolve(msg("This device does not have permission to access {host}", { host }));
      }
      return failure?.reason === "authentication"
        ? resolve(msg("AgentVela on {host} did not accept this device", { host }))
        : resolve(msg("AgentVela on {host} did not answer", { host }));
  }
}

function steps(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  relayPath: boolean,
  resolve: MFunctionType,
): string[] {
  const checkHost = resolve(
    msg("On {host}, check Settings > Sharing & access or run `agentvela relay status`.", {
      host,
    }),
  );
  switch (located.cause) {
    case "offline":
      return [
        resolve(msg("Connect this device to the internet. AgentVela reconnects on its own.")),
      ];
    case "session_pending":
      return [
        resolve(msg("Wait a moment. AgentVela retries on its own.")),
        resolve(msg("If it keeps waiting, reload or restart AgentVela on this device.")),
      ];
    case "sign_in_missing":
      return [
        resolve(msg("Reload or restart AgentVela on this device.")),
        resolve(msg("If it still does not load, sign in to AgentVela Connect again in Settings.")),
      ];
    case "approval_pending": {
      const code =
        failure?._tag === "ConnectionTransientError" ? failure.verificationCode : undefined;
      return [
        code
          ? resolve(
              msg(
                "On a device already connected to {host}, open Settings > Sharing & access and approve the device showing {code}.",
                { host, code },
              ),
            )
          : resolve(
              msg(
                "On a device already connected to {host}, open Settings > Sharing & access and approve this device.",
                { host },
              ),
            ),
        resolve(
          msg("Or run `agentvela auth connect-device approve {code}` on {host}.", {
            code: code ?? "<code>",
            host,
          }),
        ),
      ];
    }
    case "outdated":
      return [resolve(msg("Update AgentVela on {host}.", { host }))];
    case "clock_skew":
      return [
        resolve(
          msg("Turn on automatic date and time on this device and on {host}, then retry.", {
            host,
          }),
        ),
      ];
    case "session_expired":
      return [
        relayPath
          ? resolve(
              msg(
                "This device's session on {host} expired. Retry, or sign out of AgentVela Connect and sign in again.",
                { host },
              ),
            )
          : resolve(
              msg(
                "This device's session on {host} expired. Pair it again with a new pairing link from {host}.",
                { host },
              ),
            ),
      ];
    case "session_revoked":
      return [
        relayPath
          ? resolve(
              msg(
                "This device's access to {host} was revoked. Retry, or approve this device again on {host}.",
                { host },
              ),
            )
          : resolve(
              msg(
                "This device's access to {host} was revoked. Pair it again with a new pairing link from {host}.",
                { host },
              ),
            ),
      ];
    case "missing_credential":
      return [
        relayPath
          ? resolve(
              msg("Retry. If it keeps failing, sign out of AgentVela Connect and sign in again."),
            )
          : resolve(
              msg(
                "Check whether a reverse proxy in front of {host} is stripping the Authorization header, or pair this device again with a new pairing link from {host}.",
                { host },
              ),
            ),
      ];
    case "dpop_proof_rejected":
      return [
        relayPath
          ? resolve(
              msg("Retry. If it keeps failing, sign out of AgentVela Connect and sign in again."),
            )
          : resolve(
              msg(
                "Retry. If it keeps failing, check any proxy between this device and {host}, or pair this device again.",
                { host },
              ),
            ),
      ];
    case "not_linked":
      return [
        resolve(
          msg(
            "Check that this device is signed in to the same AgentVela Connect account as the host.",
          ),
        ),
        resolve(
          msg("On {host}, open Settings > Sharing & access and turn on AgentVela Connect.", {
            host,
          }),
        ),
      ];
    case "tunnel_pending":
      return [resolve(msg("Wait a minute. AgentVela retries on its own.")), checkHost];
    case "relay_error":
      return [
        resolve(msg("Wait a few minutes. AgentVela retries on its own.")),
        resolve(msg("If it keeps failing, copy the diagnostics and report it.")),
      ];
    case "server_error":
      return [
        resolve(msg("Retry. If it keeps failing, restart AgentVela on {host}.", { host })),
        resolve(
          msg(
            "If that doesn't help, copy the diagnostics and check AgentVela's log on {host} for the trace ID.",
            { host },
          ),
        ),
      ];
    case "tunnel_not_enabled":
      return [
        resolve(
          msg("On {host}, open Settings > Sharing & access and turn on AgentVela Connect.", {
            host,
          }),
        ),
      ];
    case "released":
    case "tunnel_down":
      return [
        resolve(msg("Make sure {host} is awake and AgentVela is running on it.", { host })),
        checkHost,
        resolve(
          msg(
            "A VPN, proxy, or firewall on {host} can block its outbound connection to the AgentVela Connect server.",
            { host },
          ),
        ),
      ];
    case "origin_unreachable":
    case "invalid_response":
      return [resolve(msg("Open or restart AgentVela on {host}.", { host })), checkHost];
    // The relay saw these on its way to the host, so the fix is on the host.
    case "dns":
    case "tls":
    case "refused":
    case "timeout":
    case "unknown":
      return [resolve(msg("Make sure {host} is awake and online.", { host })), checkHost];
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return [
        resolve(msg("Restart AgentVela on this device.")),
        resolve(
          msg("If it keeps failing, remove {host} from this device and add it again.", { host }),
        ),
      ];
    case "relay":
      return failure?.reason === "authentication"
        ? [resolve(msg("Sign out of AgentVela Connect and sign in again."))]
        : [
            resolve(
              msg(
                "Check that your AgentVela Connect server is running and its URL opens on this device.",
              ),
            ),
            resolve(msg("Check this device's internet connection.")),
            resolve(msg("A VPN, firewall, or ad blocker on this device can also block it.")),
          ];
    case "tunnel":
      return failure?.reason === "network" ||
        failure?.reason === "transport" ||
        failure?.reason === "timeout"
        ? [
            resolve(msg("A VPN, firewall, or DNS filter on this device can block the tunnel.")),
            resolve(msg("Try another network, or add a direct route such as a Tailscale address.")),
          ]
        : [resolve(msg("Make sure {host} is awake and online.", { host })), checkHost];
    case "server":
      if (failure?.reason === "permission") {
        return [
          relayPath
            ? resolve(
                msg(
                  "This device's sign-in to {host} does not grant the required access. Retry, or sign out of AgentVela Connect and sign in again.",
                  { host },
                ),
              )
            : resolve(
                msg(
                  "This device's sign-in to {host} does not grant the required access. Pair it again with a pairing link from {host} that grants the needed permissions.",
                  { host },
                ),
              ),
        ];
      }
      return failure?.reason === "authentication"
        ? [
            relayPath
              ? resolve(
                  msg(
                    "AgentVela on {host} did not accept this device's sign-in. Retry, or sign out of AgentVela Connect and sign in again.",
                    { host },
                  ),
                )
              : resolve(
                  msg(
                    "This device's sign-in to {host} expired or was revoked. Pair it again with a new pairing link from {host}.",
                    { host },
                  ),
                ),
          ]
        : [
            resolve(msg("Make sure AgentVela is running on {host}.", { host })),
            resolve(msg("Retry. If it keeps failing, copy the diagnostics.")),
          ];
  }
}

function helpSection(
  located: Located,
  failure: ConnectionAttemptError | null,
): T3ConnectTroubleshootingSection | null {
  switch (located.cause) {
    case "offline":
    case "outdated":
      return null;
    case "clock_skew":
    case "session_pending":
    case "sign_in_missing":
    case "approval_pending":
    case "session_expired":
    case "session_revoked":
    case "missing_credential":
    case "dpop_proof_rejected":
    case "not_linked":
    case "tunnel_not_enabled":
      return "sign-in-account-or-link-problems";
    case "relay_error":
      return "common-agentvela-connect-errors";
    case "released":
    case "tunnel_down":
    case "tunnel_pending":
    case "dns":
    case "tls":
    case "refused":
    case "timeout":
    case "unknown":
      return "the-hosts-tunnel-is-offline";
    case "server_error":
      return "agentvela-on-the-host-returned-an-error";
    case "origin_unreachable":
    case "invalid_response":
      return "the-tunnel-works-but-agentvela-does-not-answer";
    case null:
      break;
  }
  const onThisDevice =
    failure?.reason === "network" ||
    failure?.reason === "transport" ||
    failure?.reason === "timeout";
  switch (located.hop) {
    case "device":
      return null;
    case "relay":
      return failure?.reason === "authentication" ? "sign-in-account-or-link-problems" : null;
    case "tunnel":
      return onThisDevice ? null : "the-hosts-tunnel-is-offline";
    case "server":
      return failure?.reason === "authentication" || failure?.reason === "permission"
        ? "sign-in-account-or-link-problems"
        : "the-tunnel-works-but-agentvela-does-not-answer";
  }
}

const HOP_ORDER = {
  relay: ["device", "relay", "tunnel", "server"],
  direct: ["device", "server"],
} as const;

function hopLabel(hop: ConnectionHop, host: string, resolve: MFunctionType): string {
  switch (hop) {
    case "device":
      return resolve(msg("This device"));
    case "relay":
      return AGENTVELA_CONNECT_NAME;
    case "tunnel":
      return resolve(msg("{host} tunnel", { host }));
    case "server":
      return resolve(msg("AgentVela on {host}", { host }));
  }
}

/**
 * Turns a connection state into what failed, in order, and what to try. Returns
 * null when nothing has failed. Web and mobile render this same model.
 */
export function presentConnectionDiagnosis(
  input: ConnectionDiagnosisInput,
  resolve: MFunctionType = mFallback,
): ConnectionDiagnosis | null {
  const located = locate(input);
  if (located === null) return null;
  const host = input.hostLabel;
  const failure = input.state.lastFailure;
  const relayPath =
    located.hop === "relay" ||
    located.hop === "tunnel" ||
    (failure === null && input.relayStatus?.status === "offline") ||
    (failure?.via ?? input.via) === "relay";
  const order: ReadonlyArray<ConnectionHop> = HOP_ORDER[relayPath ? "relay" : "direct"];
  const failedIndex = order.indexOf(located.hop);
  const hops = order.map((hop, index): ConnectionDiagnosisHop => ({
    hop,
    label: hopLabel(hop, host, resolve),
    result:
      index === failedIndex
        ? "failed"
        : index < failedIndex && located.guessed !== true
          ? "ok"
          : "unchecked",
  }));

  // The relay health check only explains the state when no attempt has failed yet.
  const httpStatus = failure !== null ? failure.httpStatus : input.relayStatus?.endpointStatus;
  const facts: Array<readonly [string, string]> = [];
  const add = (label: string, value: string | number | null | undefined) => {
    if (value !== null && value !== undefined && value !== "") facts.push([label, String(value)]);
  };
  add(
    resolve(msg("Cause", { $context: "diagnostics field label" })),
    located.cause ?? failure?.reason,
  );
  add(resolve(msg("HTTP status")), httpStatus);
  add(
    resolve(msg("Attempts", { $context: "diagnostics field label" })),
    input.state.attempt > 0 ? input.state.attempt : null,
  );
  add(
    resolve(msg("Next retry")),
    input.state.retryAt === null
      ? null
      : DateTime.formatIso(DateTime.makeUnsafe(input.state.retryAt)),
  );
  add(
    resolve(msg("Route", { $context: "diagnostics field label" })),
    relayPath ? AGENTVELA_CONNECT_NAME : resolve(msg("Direct", { $context: "connection route" })),
  );
  add(resolve(msg("App version")), input.clientVersion);
  add(resolve(msg("Host version")), input.serverVersion);
  add(resolve(msg("Error", { $context: "diagnostics field label" })), failure?.detail);
  add(resolve(msg("Trace ID")), failure?.traceId);

  return {
    headline: headline(host, located, failure, resolve),
    retryAttempt:
      presentConnectionState(input.state).phase === "reconnecting" ? input.state.attempt : null,
    hops,
    steps: steps(host, located, failure, relayPath, resolve),
    facts,
    moreInfoUrl:
      relayPath || located.cause === "session_pending" || located.cause === "sign_in_missing"
        ? t3ConnectTroubleshootingUrl(helpSection(located, failure))
        : null,
  };
}

const HOP_MARK = { ok: "ok", failed: "FAILED", unchecked: "not checked" } as const;

/** One plain-text block for bug reports. */
export function connectionDiagnosisText(hostLabel: string, diagnosis: ConnectionDiagnosis): string {
  return [
    `AgentVela connection to ${hostLabel}: ${diagnosis.headline}`,
    "",
    ...diagnosis.hops.map((hop) => `${hop.label}: ${HOP_MARK[hop.result]}`),
    "",
    ...diagnosis.facts.map(([label, value]) => `${label}: ${value}`),
    ...(diagnosis.moreInfoUrl ? ["", `More info: ${diagnosis.moreInfoUrl}`] : []),
  ].join("\n");
}
