import { RelayAuthInvalidError } from "@t2code/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import { resolveMarkedText } from "../errors/translatable.ts";
import { relayProtectedErrorText } from "./errorPresentation.ts";

describe("relayProtectedErrorText", () => {
  it("presents clock skew as one possible cause when the relay omits the reason", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      traceId: "trace-1",
    });

    expect(resolveMarkedText(relayProtectedErrorText(error))).toBe(
      "Relay rejected the DPoP proof. Hint: Try again. If it still fails, clock skew may be the cause; check that automatic date and time is enabled on both devices.",
    );
  });

  it("keeps the clock hint for a relay that confirms a time-window failure", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      dpopFailureReason: "time_window",
      traceId: "trace-1",
    });

    expect(resolveMarkedText(relayProtectedErrorText(error))).toContain(
      "Hint: Check that automatic date and time is enabled on both devices, then try again.",
    );
  });

  it("does not blame the clock when the relay identifies another proof failure", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      dpopFailureReason: "key_mismatch",
      traceId: "trace-1",
    });

    expect(resolveMarkedText(relayProtectedErrorText(error))).toBe(
      "Relay rejected the DPoP proof. Hint: Try again. If the problem continues, copy the trace ID.",
    );
  });
});
