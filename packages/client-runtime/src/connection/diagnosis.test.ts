import { EnvironmentScopeRequiredError } from "@t3tools/contracts/environmentHttp";
import {
  EnvironmentAuthInvalidError,
  EnvironmentInternalError,
} from "@t3tools/contracts/environmentHttp";
import { describe, expect, it } from "@effect/vitest";

import { presentConnectionDiagnosis } from "./diagnosis.ts";
import { mapRemoteDpopEnvironmentError, mapRemoteEnvironmentError } from "./errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
} from "./model.ts";

const backoff = (lastFailure: ConnectionAttemptError): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "backoff",
  attempt: 3,
  lastFailure,
  retryAt: Date.UTC(2026, 9, 19, 12, 0, 30),
});

const diagnose = (state: SupervisorConnectionState) =>
  presentConnectionDiagnosis({ hostLabel: "Mac mini", state });

describe("presentConnectionDiagnosis", () => {
  it("says the host returned an error when it answered with an internal error", () => {
    const failure = mapRemoteDpopEnvironmentError(
      new EnvironmentInternalError({
        code: "internal_error",
        reason: "internal_error",
        traceId: "trace-500",
      }),
    );
    const diagnosis = diagnose(backoff(failure));
    expect(diagnosis?.headline).toBe("T3 Code on Mac mini returned an error");
    expect(diagnosis?.facts).toContainEqual(["HTTP status", "500"]);
  });

  it("explains expired, revoked, missing, proof-rejected, and forbidden access instead of generic refusal", () => {
    const expired = diagnose({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "blocked",
      attempt: 1,
      lastFailure: mapRemoteEnvironmentError(
        new EnvironmentAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_credential",
          credentialFailureReason: "session_expired",
          traceId: "trace-expired",
        }),
      ),
    });
    expect(expired?.headline).toBe("This device's session on Mac mini expired");
    expect(expired?.retryAttempt).toBeNull();
    expect(expired?.facts).toContainEqual(["Attempts", "1"]);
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
        ),
      ),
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
        ),
      ),
    );
    expect(missing?.headline).toBe("T3 Code on Mac mini did not receive this device's sign-in");
    expect(missing?.steps.join(" ")).toContain("Authorization header");
    expect(missing?.steps.join(" ")).toContain("pair this device again");

    const proofRejected = diagnose(
      backoff(
        mapRemoteDpopEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            dpopFailureReason: "request_mismatch",
            traceId: "trace-proof",
          }),
        ),
      ),
    );
    expect(proofRejected?.headline).toBe(
      "T3 Code on Mac mini rejected this device's sign-in proof",
    );
    expect(proofRejected?.steps.join(" ")).not.toContain("expired or was revoked");
    expect(proofRejected?.steps.join(" ")).toContain("pair this device again");

    const forbidden = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentScopeRequiredError({
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-scope",
          }),
        ),
      ),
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
        ),
      ),
    );
    expect(legacy?.headline).toBe("T3 Code on Mac mini did not accept this device");
    expect(legacy?.steps.join(" ")).toContain("expired or was revoked");
  });
});
