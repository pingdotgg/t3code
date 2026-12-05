import { describe, expect, it } from "@effect/vitest";
import { EnvironmentAuthInvalidError } from "@t3tools/contracts";

import { mapRemoteEnvironmentError } from "./errors.ts";

describe("connection errors", () => {
  it("reports a refused credential as an authentication failure on the host", () => {
    const error = mapRemoteEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-auth",
      }),
    );
    expect(error).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      hop: "server",
      traceId: "trace-auth",
    });
  });
});
