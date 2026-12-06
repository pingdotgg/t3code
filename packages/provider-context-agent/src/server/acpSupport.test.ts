import { assert, describe, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";

import { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

import {
  contextAgentModeForPolicy,
  contextAgentReportedGoal,
  contextAgentSteersWithPrompt,
} from "./acpSupport.ts";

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

describe("context-agent goal reports", () => {
  const sessionInfo = (
    meta: NonNullable<EffectAcpSchema.SessionNotification["_meta"]>,
  ): EffectAcpSchema.SessionNotification => ({
    sessionId: "session-1",
    update: { sessionUpdate: "session_info_update" as const, _meta: meta },
  });

  it("reads the goal the engine reports, and that it has none", () => {
    assert.deepEqual(
      contextAgentReportedGoal(
        sessionInfo({ "context-agent": { goal: { objective: "Ship it", status: "paused" } } }),
      ),
      { objective: "Ship it", status: "paused" },
    );
    assert.isNull(contextAgentReportedGoal(sessionInfo({ "context-agent": { goal: null } })));
  });

  it("says nothing for an update that carries no goal", () => {
    assert.isUndefined(
      contextAgentReportedGoal({
        sessionId: "session-1",
        update: { sessionUpdate: "session_info_update" },
      }),
    );
    assert.isUndefined(contextAgentReportedGoal(sessionInfo({ other: true })));
    assert.isUndefined(
      contextAgentReportedGoal({
        sessionId: "session-1",
        update: { sessionUpdate: "usage_update", used: 1, size: 2 },
      }),
    );
  });
});

describe("context-agent prompt steering", () => {
  const initialize = (meta: Record<string, unknown> | undefined) =>
    ({
      protocolVersion: 1,
      agentCapabilities: meta === undefined ? {} : { _meta: meta },
    }) as EffectAcpSchema.InitializeResponse;

  it("steers only when the bridge says it does", () => {
    assert.isTrue(
      contextAgentSteersWithPrompt(initialize({ "context-agent": { steersWithPrompt: true } })),
    );
    // An older bridge refuses a prompt sent while one runs.
    assert.isFalse(contextAgentSteersWithPrompt(initialize(undefined)));
    assert.isFalse(contextAgentSteersWithPrompt(initialize({ "context-agent": {} })));
  });
});
