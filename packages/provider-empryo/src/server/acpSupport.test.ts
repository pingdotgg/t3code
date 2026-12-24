import { assert, describe, it } from "@effect/vitest";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as Effect from "effect/Effect";

import {
  empryoApprovalsForPolicy,
  empryoPermissionDisposition,
  requireEmpryoApprovals,
} from "./acpSupport.ts";

const policy = (runtimeMode: RuntimeMode, extra: Record<string, unknown> = {}) => ({
  runtimeMode,
  interactionMode: "default" as const,
  cwd: "/repo",
  ...extra,
});
const request: EffectAcpSchema.RequestPermissionRequest = {
  sessionId: "session",
  toolCall: { toolCallId: "call", title: "rm -rf build", kind: "execute" },
  options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
};

describe("Empryo permissions", () => {
  it.each([
    ["approval-required", "ask"],
    ["auto-accept-edits", "ask"],
    ["auto", "review"],
    ["full-access", "full"],
  ] as const)("runs %s with Empryo's %s approvals", (runtimeMode, approvals) => {
    assert.equal(empryoApprovalsForPolicy(policy(runtimeMode)), approvals);
  });

  it("sends what Empryo asks to the user and keeps an explicit policy supervised", () => {
    assert.equal(empryoPermissionDisposition(policy("auto"), request), "ask");
    const readOnly = policy("full-access", {
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly" },
    });
    assert.equal(empryoApprovalsForPolicy(readOnly), "ask");
    assert.equal(empryoPermissionDisposition(readOnly, request), "deny");
  });

  it.effect("refuses an Empryo without the approvals option", () =>
    Effect.gen(function* () {
      const { runtime } = yield* makeFakeAcpRuntime({ configOptions: [] });
      const error = yield* Effect.flip(requireEmpryoApprovals(runtime));
      assert.include(error.message, "permission modes");
    }),
  );
});
