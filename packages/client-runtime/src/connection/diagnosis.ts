import {
  t3ConnectTroubleshootingUrl,
  type T3ConnectTroubleshootingSection,
} from "@t3tools/contracts/environmentHttp";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";

import type {
  ConnectionAttemptError,
  ConnectionFailureCause,
  ConnectionHop,
  SupervisorConnectionState,
} from "./model.ts";
import type { SandboxSleepState } from "../state/sandboxLogic.ts";
import { presentConnectionState } from "./presentation.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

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
  /** The troubleshooting guide section for this failure. Null for direct routes, except a missing T3 Connect sign-in. */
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
  /** From the last connection; the host may have been updated since. */
  readonly serverVersion?: string | null | undefined;
  readonly isSandbox?: boolean | undefined;
  readonly sandboxSleepState?: SandboxSleepState | null | undefined;
}

interface Located {
  readonly hop: ConnectionHop;
  readonly cause:
    | ConnectionFailureCause
    | "offline"
    | "outdated"
    | "released"
    | "sandbox_asleep"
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
  if (input.sandboxSleepState === "asleep") {
    return { hop: input.via === "relay" ? "tunnel" : "server", cause: "sandbox_asleep" };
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

function isAmbiguousSandboxDisconnect(
  located: Located,
  failure: ConnectionAttemptError | null,
  isSandbox: boolean,
): boolean {
  if (!isSandbox) return false;
  if (located.hop !== "tunnel" && located.hop !== "server") return false;
  if (
    located.hop === "server" &&
    (failure?.reason === "authentication" || failure?.reason === "permission")
  ) {
    return false;
  }
  return (
    located.cause === "tunnel_down" ||
    located.cause === "released" ||
    located.cause === "timeout" ||
    located.cause === null
  );
}

function headline(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  resolve: M,
  isSandbox: boolean,
): string {
  if (located.cause === "sandbox_asleep") {
    return resolve(msg`${{ host }} is asleep`);
  }
  if (isAmbiguousSandboxDisconnect(located, failure, isSandbox)) {
    return resolve(msg`${{ host }} may be asleep or its tunnel is offline`);
  }
  switch (located.cause) {
    case "offline":
      return resolve(msg("This device is offline"));
    case "session_pending":
      return resolve(msg("This device is still loading its S3 Connect sign-in"));
    case "sign_in_missing":
      return resolve(msg("This device's S3 Connect sign-in did not load"));
    case "approval_pending":
      return resolve(msg`${{ host }} is waiting for someone to approve this device`);
    case "outdated":
      return resolve(msg`${{ host }} runs an older S3 Code`);
    case "clock_skew":
      return resolve(msg("This device's clock is off"));
    case "session_expired":
      return resolve(msg`This device's session on ${{ host }} expired`);
    case "session_revoked":
      return resolve(msg`This device's access to ${{ host }} was revoked`);
    case "missing_credential":
      return resolve(msg`S3 Code on ${{ host }} did not receive this device's sign-in`);
    case "dpop_proof_rejected":
      return located.hop === "relay"
        ? resolve(msg("S3 Connect rejected this device's sign-in proof"))
        : resolve(msg`S3 Code on ${{ host }} rejected this device's sign-in proof`);
    case "not_linked":
      return resolve(msg`${{ host }} is not linked to your S3 Connect account`);
    case "relay_error":
      return resolve(msg("S3 Connect returned an error"));
    case "server_error":
      return resolve(msg`S3 Code on ${{ host }} returned an error`);
    case "tunnel_pending":
      return resolve(msg`${{ host }}'s tunnel is still being set up`);
    case "tunnel_not_enabled":
      return resolve(msg`S3 Connect is not turned on for ${{ host }}`);
    case "released":
    case "tunnel_down":
      return resolve(msg`${{ host }}'s tunnel is offline`);
    case "origin_unreachable":
      return resolve(msg`Tunnel works, but S3 Code on ${{ host }} did not answer`);
    case "invalid_response":
      return resolve(msg`S3 Code on ${{ host }} sent an unexpected answer`);
    case "dns":
      return resolve(msg`${{ host }}'s tunnel address did not resolve`);
    case "tls":
      return resolve(msg`Secure connection to ${{ host }}'s tunnel failed`);
    case "refused":
      return resolve(msg`${{ host }}'s tunnel refused the connection`);
    case "timeout":
      return resolve(msg`${{ host }} did not answer in time`);
    case "unknown":
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return resolve(msg("This device could not prepare the connection"));
    case "relay":
      if (failure?.reason === "timeout") {
        return resolve(msg`${{ host: T3_CONNECT_NAME }} did not answer in time`);
      }
      return failure?.reason === "authentication"
        ? resolve(msg("S3 Connect did not accept this device's sign-in"))
        : resolve(msg("This device can't reach S3 Connect"));
    case "tunnel":
      // The relay already reached the host when this device fails on its own.
      return failure?.reason === "network" ||
        failure?.reason === "transport" ||
        failure?.reason === "timeout"
        ? resolve(msg`This device can't reach ${{ host }}'s tunnel`)
        : resolve(msg`S3 Connect could not reach ${{ host }}'s tunnel`);
    case "server":
      if (failure?.reason === "permission") {
        return resolve(msg`This device does not have permission to access ${{ host }}`);
      }
      return failure?.reason === "authentication"
        ? resolve(msg`S3 Code on ${{ host }} did not accept this device`)
        : resolve(msg`S3 Code on ${{ host }} did not answer`);
  }
}

function steps(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  relayPath: boolean,
  resolve: M,
  isSandbox: boolean,
): string[] {
  if (located.cause === "sandbox_asleep") {
    return [
      resolve(msg`Wake ${{ host }} to reconnect.`),
      resolve(msg("Sandboxes sleep automatically when idle and keep their workspace state.")),
    ];
  }
  if (isAmbiguousSandboxDisconnect(located, failure, isSandbox)) {
    return [
      resolve(msg`Wake ${{ host }} to start it and reconnect its tunnel.`),
      resolve(msg("If it is already awake, check its status on the Sandboxes page or retry.")),
    ];
  }
  const checkHost = resolve(
    msg`On ${{ host }}, check Settings > Sharing & access or run \`t3 connect status\`.`,
  );
  switch (located.cause) {
    case "offline":
      return [resolve(msg("Connect this device to the internet. S3 Code reconnects on its own."))];
    case "session_pending":
      return [
        resolve(msg("Wait a moment. S3 Code retries on its own.")),
        resolve(msg("If it keeps waiting, reload or restart S3 Code on this device.")),
      ];
    case "sign_in_missing":
      return [
        resolve(msg("Reload or restart S3 Code on this device.")),
        resolve(msg("If it still does not load, sign in to S3 Connect again in Settings.")),
      ];
    case "approval_pending": {
      const code =
        failure?._tag === "ConnectionTransientError" ? failure.verificationCode : undefined;
      return [
        code
          ? resolve(
              msg`On a device already connected to ${{ host }}, open Settings > Sharing & access and approve the device showing ${{ code }}.`,
            )
          : resolve(
              msg`On a device already connected to ${{ host }}, open Settings > Sharing & access and approve this device.`,
            ),
        resolve(
          msg`Or run \`t3 auth connect-device approve ${{ code: code ?? "<code>" }}\` on ${{ host }}.`,
        ),
      ];
    }
    case "outdated":
      return [resolve(msg`Update S3 Code on ${{ host }}.`)];
    case "clock_skew":
      return [
        resolve(
          msg`Turn on automatic date and time on this device and on ${{ host }}, then retry.`,
        ),
      ];
    case "session_expired":
      return [
        relayPath
          ? resolve(
              msg`This device's session on ${{ host }} expired. Retry, or sign out of S3 Connect and sign in again.`,
            )
          : resolve(
              msg`This device's session on ${{ host }} expired. Pair it again with a new pairing link from ${{ host }}.`,
            ),
      ];
    case "session_revoked":
      return [
        relayPath
          ? resolve(
              msg`This device's access to ${{ host }} was revoked. Retry, or approve this device again on ${{ host }}.`,
            )
          : resolve(
              msg`This device's access to ${{ host }} was revoked. Pair it again with a new pairing link from ${{ host }}.`,
            ),
      ];
    case "missing_credential":
      return [
        relayPath
          ? resolve(msg("Retry. If it keeps failing, sign out of S3 Connect and sign in again."))
          : resolve(
              msg`Check whether a reverse proxy in front of ${{ host }} is stripping the Authorization header, or pair this device again with a new pairing link from ${{ host }}.`,
            ),
      ];
    case "dpop_proof_rejected":
      return [
        relayPath
          ? resolve(msg("Retry. If it keeps failing, sign out of S3 Connect and sign in again."))
          : resolve(
              msg`Retry. If it keeps failing, check any proxy between this device and ${{ host }}, or pair this device again.`,
            ),
      ];
    case "not_linked":
      return [
        resolve(
          msg("Check that this device is signed in to the same S3 Connect account as the host."),
        ),
        resolve(msg`On ${{ host }}, open Settings > Sharing & access and turn S3 Connect on.`),
      ];
    case "tunnel_pending":
      return [resolve(msg("Wait a minute. S3 Code retries on its own.")), checkHost];
    case "relay_error":
      return [
        resolve(msg("Wait a few minutes. S3 Code retries on its own.")),
        resolve(msg("If it keeps failing, copy the diagnostics and report it.")),
      ];
    case "server_error":
      return [
        resolve(msg`Retry. If it keeps failing, restart S3 Code on ${{ host }}.`),
        resolve(
          msg`If that doesn't help, copy the diagnostics and check S3 Code's log on ${{ host }} for the trace ID.`,
        ),
      ];
    case "tunnel_not_enabled":
      return [
        resolve(msg`On ${{ host }}, open Settings > Sharing & access and turn S3 Connect on.`),
      ];
    case "released":
    case "tunnel_down":
      return [
        resolve(msg`Make sure ${{ host }} is awake and S3 Code is running on it.`),
        checkHost,
        resolve(
          msg`A VPN or Tailscale exit node on ${{ host }} can block the tunnel (port 7844). Turn it off or allow the tunnel.`,
        ),
      ];
    case "origin_unreachable":
    case "invalid_response":
      return [resolve(msg`Open or restart S3 Code on ${{ host }}.`), checkHost];
    // The relay saw these on its way to the host, so the fix is on the host.
    case "dns":
    case "tls":
    case "refused":
    case "timeout":
    case "unknown":
      return [resolve(msg`Make sure ${{ host }} is awake and online.`), checkHost];
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return [
        resolve(msg("Restart S3 Code on this device.")),
        resolve(msg`If it keeps failing, remove ${{ host }} from this device and add it again.`),
      ];
    case "relay":
      if (failure?.reason === "timeout") {
        return [
          resolve(msg("Wait a few minutes. S3 Code retries on its own.")),
          resolve(msg("A VPN, firewall, or ad blocker on this device can block S3 Connect.")),
          resolve(msg("Try another network, or add a direct route such as a Tailscale address.")),
        ];
      }
      return failure?.reason === "authentication"
        ? [resolve(msg("Sign out of S3 Connect and sign in again."))]
        : [
            resolve(msg("Check this device's internet connection.")),
            resolve(msg("A VPN, firewall, or ad blocker on this device can block S3 Connect.")),
          ];
    case "tunnel":
      return failure?.reason === "network" ||
        failure?.reason === "transport" ||
        failure?.reason === "timeout"
        ? [
            resolve(msg("A VPN, firewall, or DNS filter on this device can block the tunnel.")),
            resolve(msg("Try another network, or add a direct route such as a Tailscale address.")),
          ]
        : [resolve(msg`Make sure ${{ host }} is awake and online.`), checkHost];
    case "server":
      if (failure?.reason === "permission") {
        return [
          relayPath
            ? resolve(
                msg`This device's sign-in to ${{ host }} does not grant the required access. Retry, or sign out of S3 Connect and sign in again.`,
              )
            : resolve(
                msg`This device's sign-in to ${{ host }} does not grant the required access. Pair it again with a pairing link from ${{ host }} that grants the needed permissions.`,
              ),
        ];
      }
      return failure?.reason === "authentication"
        ? [
            relayPath
              ? resolve(
                  msg`S3 Code on ${{ host }} did not accept this device's sign-in. Retry, or sign out of S3 Connect and sign in again.`,
                )
              : resolve(
                  msg`This device's sign-in to ${{ host }} expired or was revoked. Pair it again with a new pairing link from ${{ host }}.`,
                ),
          ]
        : [
            resolve(msg`Make sure S3 Code is running on ${{ host }}.`),
            resolve(msg("Retry. If it keeps failing, copy the diagnostics.")),
          ];
  }
}

function helpSection(
  located: Located,
  failure: ConnectionAttemptError | null,
): T3ConnectTroubleshootingSection {
  switch (located.cause) {
    case "offline":
      return "this-device-cant-reach-t3-connect";
    case "outdated":
      return "the-host-runs-an-older-t3-code";
    case "clock_skew":
      return "the-clock-is-off";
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
      return "t3-connect-returned-an-error";
    case "released":
    case "tunnel_down":
    case "tunnel_pending":
    case "sandbox_asleep":
      return "the-hosts-tunnel-is-offline";
    case "server_error":
      return "t3-code-on-the-host-returned-an-error";
    case "origin_unreachable":
    case "invalid_response":
      return "the-tunnel-works-but-t3-code-does-not-answer";
    case "dns":
    case "tls":
    case "refused":
    case "timeout":
    case "unknown":
      return "the-t3-connect-address-does-not-resolve-or-answer";
    case null:
      break;
  }
  const onThisDevice =
    failure?.reason === "network" ||
    failure?.reason === "transport" ||
    failure?.reason === "timeout";
  switch (located.hop) {
    case "device":
      return "this-device-cant-reach-t3-connect";
    case "relay":
      return failure?.reason === "authentication"
        ? "sign-in-account-or-link-problems"
        : "this-device-cant-reach-t3-connect";
    case "tunnel":
      return onThisDevice ? "this-device-cant-reach-t3-connect" : "the-hosts-tunnel-is-offline";
    case "server":
      return failure?.reason === "authentication" || failure?.reason === "permission"
        ? "sign-in-account-or-link-problems"
        : "the-tunnel-works-but-t3-code-does-not-answer";
  }
}

const T3_CONNECT_NAME = "S3 Connect";

const HOP_ORDER = {
  relay: ["device", "relay", "tunnel", "server"],
  direct: ["device", "server"],
} as const;

function hopLabel(hop: ConnectionHop, host: string, resolve: M): string {
  switch (hop) {
    case "device":
      return resolve(msg("This device"));
    case "relay":
      return T3_CONNECT_NAME;
    case "tunnel":
      return resolve(msg`${{ host }} tunnel`);
    case "server":
      return resolve(msg`S3 Code on ${{ host }}`);
  }
}

/**
 * Turns a connection state into what failed, in order, and what to try. Returns
 * null when nothing has failed. Web and mobile render this same model.
 */
export function presentConnectionDiagnosis(
  input: ConnectionDiagnosisInput,
  resolve: M = mSource,
): ConnectionDiagnosis | null {
  const located = locate(input);
  if (located === null) return null;
  const host = input.hostLabel;
  const failure = input.state.lastFailure;
  const isSandbox = Boolean(input.isSandbox || input.sandboxSleepState != null);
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
    resolve(msg({ context: "diagnostics field label" })`Cause`),
    located.cause ?? failure?.reason,
  );
  if (input.sandboxSleepState) {
    add(resolve(msg({ context: "diagnostics field label" })`Sandbox`), input.sandboxSleepState);
  }
  add(resolve(msg("HTTP status")), httpStatus);
  add(
    resolve(msg({ context: "diagnostics field label" })`Attempts`),
    input.state.attempt > 0 ? input.state.attempt : null,
  );
  add(
    resolve(msg("Next retry")),
    input.state.retryAt === null
      ? null
      : DateTime.formatIso(DateTime.makeUnsafe(input.state.retryAt)),
  );
  add(
    resolve(msg({ context: "diagnostics field label" })`Route`),
    relayPath ? "S3 Connect" : resolve(msg({ context: "connection route" })`Direct`),
  );
  add(resolve(msg("App version")), input.clientVersion);
  add(resolve(msg("Last known host version")), input.serverVersion);
  add(resolve(msg({ context: "diagnostics field label" })`Error`), failure?.detail);
  add(resolve(msg("Trace ID")), failure?.traceId);

  const hideTunnelHelpForSandbox =
    located.cause === "sandbox_asleep" || isAmbiguousSandboxDisconnect(located, failure, isSandbox);

  return {
    headline: headline(host, located, failure, resolve, isSandbox),
    retryAttempt:
      presentConnectionState(input.state).phase === "reconnecting" ? input.state.attempt : null,
    hops,
    steps: steps(host, located, failure, relayPath, resolve, isSandbox),
    facts,
    moreInfoUrl:
      !hideTunnelHelpForSandbox &&
      (relayPath || located.cause === "session_pending" || located.cause === "sign_in_missing")
        ? t3ConnectTroubleshootingUrl(helpSection(located, failure))
        : null,
  };
}

const HOP_MARK = { ok: "ok", failed: "FAILED", unchecked: "not checked" } as const;

/** One plain-text block for bug reports. */
export function connectionDiagnosisText(hostLabel: string, diagnosis: ConnectionDiagnosis): string {
  return [
    `S3 Code connection to ${hostLabel}: ${diagnosis.headline}`,
    "",
    ...diagnosis.hops.map((hop) => `${hop.label}: ${HOP_MARK[hop.result]}`),
    "",
    ...diagnosis.facts.map(([label, value]) => `${label}: ${value}`),
    ...(diagnosis.moreInfoUrl ? ["", `More info: ${diagnosis.moreInfoUrl}`] : []),
  ].join("\n");
}
