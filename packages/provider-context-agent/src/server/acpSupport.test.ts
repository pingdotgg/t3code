import { assert, describe, it } from "@effect/vitest";

import { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

import { contextAgentModeForPolicy } from "./acpSupport.ts";

const policy = (runtimeMode: ProviderAdapterV2RuntimePolicy["runtimeMode"]) =>
  ProviderAdapterV2RuntimePolicy.make({ runtimeMode, interactionMode: "default", cwd: "/work" });

describe("context-agent permission modes", () => {
  it("runs each runtime mode on the engine mode that asks about the same things", () => {
    assert.equal(contextAgentModeForPolicy(policy("approval-required")), "supervised");
    assert.equal(contextAgentModeForPolicy(policy("auto-accept-edits")), "ask");
    assert.equal(contextAgentModeForPolicy(policy("auto")), "auto");
    assert.equal(contextAgentModeForPolicy(policy("full-access")), "full");
  });

  it("runs an explicit approval or sandbox policy on the strictest mode", () => {
    assert.equal(
      contextAgentModeForPolicy({ ...policy("full-access"), approvalPolicy: "on-request" }),
      "supervised",
    );
    assert.equal(
      contextAgentModeForPolicy({ ...policy("auto"), sandboxPolicy: { type: "read-only" } }),
      "supervised",
    );
  });
});
