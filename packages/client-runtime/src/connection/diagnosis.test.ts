import { EnvironmentAuthInvalidError, EnvironmentScopeRequiredError } from "@t3tools/contracts";
import { translateUi } from "@t3tools/shared/uiLocale";
import {
  RelayEnvironmentEndpointUnavailableError,
  type RelayProtectedError,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import { mSource, msg } from "gt-i18n";

import { presentConnectionDiagnosis } from "./diagnosis.ts";
import {
  mapManagedRelayError,
  mapRemoteDpopEnvironmentError,
  mapRemoteEnvironmentError,
} from "./errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
  ConnectionBlockedError,
  ConnectionTransientError,
} from "./model.ts";
import { ManagedRelayRequestFailedError } from "../relay/managedRelay.ts";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../rpc/http.ts";

const backoff = (lastFailure: ConnectionAttemptError): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "backoff",
  attempt: 3,
  lastFailure,
  retryAt: Date.UTC(2026, 9, 19, 12, 0, 30),
});

const fromRelay = (relayError: RelayProtectedError) =>
  mapManagedRelayError(
    new ManagedRelayRequestFailedError({
      action: "connect relay environment",
      cause: relayError,
      relayError,
    }),
  );

const unavailable = (
  endpointFailure: "tunnel_down" | "origin_unreachable" | "unknown",
  endpointStatus?: number,
) =>
  fromRelay(
    new RelayEnvironmentEndpointUnavailableError({
      code: "environment_endpoint_unavailable",
      reason: "endpoint_request_failed",
      endpointFailure,
      ...(endpointStatus === undefined ? {} : { endpointStatus }),
      traceId: "trace-1",
    }),
  );

const diagnose = (state: SupervisorConnectionState, via: "relay" | "direct" = "relay") =>
  presentConnectionDiagnosis({ hostLabel: "Mac mini", state, via });

const results = (state: SupervisorConnectionState, via?: "relay" | "direct") =>
  diagnose(state, via)?.hops.map((hop) => `${hop.hop}:${hop.result}`);

describe("presentConnectionDiagnosis", () => {
  it("tells a working tunnel apart from T3 Code not answering", () => {
    expect(diagnose(backoff(unavailable("origin_unreachable")))?.headline).toBe(
      "Tunnel works, but T3 Code on Mac mini did not answer",
    );
    expect(results(backoff(unavailable("origin_unreachable")), "direct")).toEqual([
      "device:ok",
      "relay:ok",
      "tunnel:ok",
      "server:failed",
    ]);
  });

  it.each([502, 503])(
    "preserves HTTP %i in client, legacy relay, and current relay diagnostics",
    (status) => {
      const response = new RemoteEnvironmentAuthUndeclaredStatusError({
        requestUrl: "https://environment.example.test/api/auth/websocket-ticket/rpc",
        status,
      });
      const relayDiagnoses = (["origin_unreachable", "unknown"] as const).flatMap(
        (endpointFailure) => [
          diagnose(backoff(unavailable(endpointFailure, status))),
          presentConnectionDiagnosis({
            hostLabel: "Mac mini",
            state: AVAILABLE_CONNECTION_STATE,
            via: "relay",
            relayStatus: { status: "offline", endpointFailure, endpointStatus: status },
          }),
        ],
      );
      for (const diagnosis of [
        diagnose(backoff(mapRemoteEnvironmentError(response, "relay"))),
        ...relayDiagnoses,
      ]) {
        expect(diagnosis?.headline).toBe("T3 Connect returned an error");
        expect(diagnosis?.hops.map((hop) => hop.result)).toEqual([
          "ok",
          "ok",
          "unchecked",
          "unchecked",
        ]);
        expect(diagnosis?.facts).toContainEqual(["HTTP status", String(status)]);
        expect(diagnosis?.steps.join(" ")).toMatch(/retry|try again/i);
        expect(diagnosis?.moreInfoUrl).toBe(
          "https://github.com/uiliugang/t3code/blob/main/docs/user/t3-connect-troubleshooting.md#t3-connect-returned-an-error",
        );
      }
      expect(
        diagnose(backoff(mapRemoteEnvironmentError(response, "direct")), "direct")?.hops.map(
          (hop) => hop.hop,
        ),
      ).toEqual(["device", "server"]);
    },
  );

  it("blames this device when it cannot reach a tunnel the relay already reached", () => {
    const failure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
      "relay",
    );
    // A learned LAN route makes the environment's usual route direct; the failure still names the relay.
    const diagnosis = diagnose(backoff(failure), "direct");
    expect(diagnosis?.headline).toBe("This device can't reach Mac mini's tunnel");
    expect(diagnosis?.hops).toHaveLength(4);
    expect(diagnosis?.steps.join(" ")).not.toContain("On Mac mini");
  });

  it("stops at T3 Connect when this device cannot reach the relay", () => {
    const failure = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        transportFailed: true,
        cause: new TypeError("Failed to fetch"),
      }),
    );
    expect(diagnose(backoff(failure))?.headline).toBe("This device can't reach T3 Connect");
    expect(results(backoff(failure))).toEqual([
      "device:ok",
      "relay:failed",
      "tunnel:unchecked",
      "server:unchecked",
    ]);
  });

  it("uses the relay health check before any connect attempt fails", () => {
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "relay",
      relayStatus: { status: "offline", endpointFailure: "tunnel_down", endpointStatus: 530 },
    });
    expect(diagnosis?.headline).toBe("Mac mini's tunnel is offline");
    const origin = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "direct",
      relayStatus: { status: "offline", endpointFailure: "origin_unreachable" },
    });
    expect(origin?.hops.map((hop) => hop.hop)).toEqual(["device", "relay", "tunnel", "server"]);
  });

  it("blames this device, not the host, while its own T3 Connect sign-in loads", () => {
    const failure = new ConnectionTransientError({
      reason: "session-pending",
      detail: "Waiting for the T3 Connect sign-in to load.",
    });
    const diagnosis = diagnose(backoff(failure));
    expect(diagnosis?.headline).not.toContain("did not answer");
    expect(diagnosis?.hops.find((hop) => hop.result === "failed")?.hop).toBe("device");
    expect(diagnosis?.steps.join(" ")).not.toContain("Mac mini");
    expect(diagnosis?.moreInfoUrl).toContain("sign-in-account-or-link-problems");
    // A host with a LAN route as well uses the direct route, still authorized through T3 Connect.
    expect(diagnose(backoff(failure), "direct")?.moreInfoUrl).toContain(
      "sign-in-account-or-link-problems",
    );
  });

  it("asks for approval on the host instead of reporting it unreachable", () => {
    const state = backoff(
      new ConnectionTransientError({
        reason: "approval-pending",
        detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
        i18nMessage: ["Approve this device on Mac mini. It shows code K7QM-2XFD."],
        verificationCode: "K7QM-2XFD",
        hop: "server",
        via: "relay",
        failureCause: "approval_pending",
      }),
    );
    const diagnosis = diagnose(state);
    expect(diagnosis?.headline).toBe("Mac mini is waiting for someone to approve this device");
    expect(diagnosis?.steps.join(" ")).toContain("t3 auth connect-device approve K7QM-2XFD");
    const localized = presentConnectionDiagnosis(
      { hostLabel: "Mac mini", state, via: "relay" },
      translateUi.bind(null, "zh-CN"),
      (encoded) =>
        mSource(
          encoded === "Approve this device on Mac mini. It shows code K7QM-2XFD."
            ? (msg("请在 Mac mini 上批准验证码为 K7QM-2XFD 的设备。") as typeof encoded)
            : encoded,
        ),
    );
    expect(localized?.facts.map(([, value]) => value)).toContain(
      "请在 Mac mini 上批准验证码为 K7QM-2XFD 的设备。",
    );
    expect(localized?.headline).toBe("Mac mini 正在等待批准此设备");
    expect(localized?.steps[0]).toContain("批准显示验证码 K7QM-2XFD 的设备");
    expect(localized?.steps[1]).toContain("t3 auth connect-device approve K7QM-2XFD");

    const encrypted = backoff(
      new ConnectionTransientError({
        reason: "approval-pending",
        detail: "Waiting for approval",
        failureCause: "approval_pending",
        verificationCode: "K7QM-2XFD",
        approvalMethod: "host-cli",
        hop: "server",
        via: "relay",
      }),
    );
    const guidance = diagnose(encrypted)?.steps;
    expect(guidance?.[0]).toContain("Settings > Sharing & access");
    expect(guidance?.[0]).toContain("code matches K7QM-2XFD");
    expect(guidance?.[1]).toContain("t3 auth connect-device approve K7QM-2XFD");
    expect(
      presentConnectionDiagnosis(
        { hostLabel: "Mac mini", state: encrypted, via: "relay" },
        translateUi.bind(null, "zh-CN"),
      )?.steps[0],
    ).toContain("验证码与 K7QM-2XFD 一致时批准");
  });

  it("tells a host that refused this device's login to sign in again, not to start T3 Code", () => {
    const failure = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      }),
    );
    const steps = diagnose(backoff(failure), "direct")?.steps.join(" ");
    expect(steps).not.toContain("Make sure T3 Code is running");
    expect(steps).toMatch(/pair|sign in/i);
  });

  it("does not report hops as working when the failure names none", () => {
    const failure = new ConnectionBlockedError({
      reason: "authentication",
      detail: "Your cloud sign-in changed. Sign in again to authorize the environment.",
    });
    expect(results(backoff(failure))).not.toContainEqual(expect.stringMatching(/:ok$/));
  });

  it("keeps the relay health status out of a failure that has its own cause", () => {
    const failure = mapRemoteEnvironmentError(
      new RemoteEnvironmentAuthFetchError({ message: "Failed to fetch", cause: new TypeError() }),
    );
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: backoff(failure),
      via: "direct",
      relayStatus: { status: "offline", endpointFailure: "tunnel_down", endpointStatus: 530 },
    });
    expect(diagnosis?.facts.map(([label]) => label)).not.toContain("HTTP status");
  });

  it("explains expired, revoked, missing, proof-rejected, and forbidden access instead of generic refusal", () => {
    const expired = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_expired",
            traceId: "trace-expired",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(expired?.headline).toBe("This device's session on Mac mini expired");
    expect(expired?.steps.join(" ")).toContain("session on Mac mini expired");
    expect(expired?.facts).toContainEqual(["Cause", "session_expired"]);

    const revoked = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_revoked",
            traceId: "trace-revoked",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(revoked?.headline).toBe("This device's access to Mac mini was revoked");
    expect(revoked?.steps.join(" ")).toContain("access to Mac mini was revoked");
    expect(revoked?.facts).toContainEqual(["Cause", "session_revoked"]);

    const missing = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-missing",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(missing?.headline).toBe("T3 Code on Mac mini did not receive this device's sign-in");
    expect(missing?.steps.join(" ")).toContain("Authorization header");
    expect(missing?.steps.join(" ")).toContain("pair this device again");

    const missingViaRelay = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-missing-relay",
          }),
          "relay",
        ),
      ),
      "relay",
    );
    expect(missingViaRelay?.headline).toBe(
      "T3 Code on Mac mini did not receive this device's sign-in",
    );
    expect(missingViaRelay?.steps.join(" ")).toContain("sign out of T3 Connect and sign in again");
    expect(missingViaRelay?.steps.join(" ")).not.toContain("pair");

    const proofRejected = diagnose(
      backoff(
        mapRemoteDpopEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            dpopFailureReason: "request_mismatch",
            traceId: "trace-proof",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(proofRejected?.headline).toBe(
      "T3 Code on Mac mini rejected this device's sign-in proof",
    );
    expect(proofRejected?.steps.join(" ")).not.toContain("expired or was revoked");
    expect(proofRejected?.steps.join(" ")).toContain("pair this device again");

    const proofRejectedViaRelay = diagnose(
      backoff(
        mapRemoteDpopEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            dpopFailureReason: "request_mismatch",
            traceId: "trace-proof-relay",
          }),
          "relay",
        ),
      ),
      "relay",
    );
    expect(proofRejectedViaRelay?.headline).toBe(
      "T3 Code on Mac mini rejected this device's sign-in proof",
    );
    expect(proofRejectedViaRelay?.steps.join(" ")).toContain(
      "sign out of T3 Connect and sign in again",
    );
    expect(proofRejectedViaRelay?.steps.join(" ")).not.toContain("pair");

    const forbidden = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentScopeRequiredError({
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-scope",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(forbidden?.headline).toBe("This device does not have permission to access Mac mini");
    expect(forbidden?.steps.join(" ")).not.toContain("Make sure T3 Code is running");
    expect(forbidden?.steps.join(" ")).toContain("permissions");

    const legacy = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-legacy",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(legacy?.headline).toBe("T3 Code on Mac mini did not accept this device");
    expect(legacy?.steps.join(" ")).toContain("expired or was revoked");
  });
});
