import { assert, describe, it } from "@effect/vitest";
import type * as EffectAcpSchema from "effect-acp/compat";

import { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";

import {
  contextAgentAcpArgs,
  contextAgentApprovalOptions,
  contextAgentForkFromTurn,
  contextAgentModeForPolicy,
  contextAgentReportedGoal,
  contextAgentSteersWithPrompt,
  ContextAgentAgents,
  ContextAgentWork,
} from "./acpSupport.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const policy = (runtimeMode: ProviderAdapterV2RuntimePolicy["runtimeMode"]) =>
  ProviderAdapterV2RuntimePolicy.make({ runtimeMode, interactionMode: "default", cwd: "/work" });

describe("context-agent bridge arguments", () => {
  it("points the bridge at the App URL's port", () => {
    assert.deepEqual(contextAgentAcpArgs("http://127.0.0.1:5180/"), ["acp", "--port", "5180"]);
    assert.deepEqual(contextAgentAcpArgs(" http://localhost:5173 "), ["acp", "--port", "5173"]);
    assert.deepEqual(contextAgentAcpArgs("http://127.0.0.1"), ["acp", "--port", "80"]);
  });

  it("leaves the bridge's own port for an App URL it cannot read", () => {
    assert.deepEqual(contextAgentAcpArgs("not a url"), ["acp"]);
    assert.deepEqual(contextAgentAcpArgs("file:///tmp/app"), ["acp"]);
  });
});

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

describe("context-agent fork from a turn", () => {
  const initialize = (forkMeta: Record<string, unknown> | undefined) =>
    ({
      protocolVersion: 1,
      agentCapabilities:
        forkMeta === undefined ? {} : { sessionCapabilities: { fork: { _meta: forkMeta } } },
    }) as EffectAcpSchema.InitializeResponse;
  const sessionInfo = (
    meta: NonNullable<EffectAcpSchema.SessionNotification["_meta"]>,
  ): EffectAcpSchema.SessionNotification => ({
    sessionId: "session-1",
    update: { sessionUpdate: "session_info_update" as const, _meta: meta },
  });

  it("forks at a turn only when the bridge says it does", () => {
    assert.isTrue(
      contextAgentForkFromTurn.supported(initialize({ "context-agent": { forksFromTurn: true } })),
    );
    // An older bridge has no session/fork.
    assert.isFalse(contextAgentForkFromTurn.supported(initialize(undefined)));
    assert.isFalse(contextAgentForkFromTurn.supported(initialize({ "context-agent": {} })));
  });

  it("keeps the message id the bridge names for a prompt and forks through it", () => {
    assert.equal(
      contextAgentForkFromTurn.nativeTurnId(
        sessionInfo({ "context-agent": { userMessageId: "message-1" } }),
      ),
      "message-1",
    );
    // A goal report is no message.
    assert.isUndefined(
      contextAgentForkFromTurn.nativeTurnId(sessionInfo({ "context-agent": { goal: null } })),
    );
    assert.isUndefined(
      contextAgentForkFromTurn.nativeTurnId({
        sessionId: "session-1",
        update: { sessionUpdate: "usage_update", used: 1, size: 2 },
      }),
    );
    assert.deepEqual(contextAgentForkFromTurn.forkMeta("message-1"), {
      "context-agent": { throughMessageId: "message-1" },
    });
  });
});

describe("context-agent work reports", () => {
  const decode = Schema.decodeUnknownOption(ContextAgentWork);

  it("reads the bridge's start and end of a relayed run", () => {
    assert.deepEqual(Option.getOrNull(decode({ sessionId: "s", state: "running" })), {
      sessionId: "s",
      state: "running",
    });
    assert.isTrue(Option.isSome(decode({ sessionId: "s", state: "idle" })));
    assert.isTrue(Option.isNone(decode({ sessionId: "s", state: "done" })));
  });
});

describe("context-agent agents reports", () => {
  const decode = Schema.decodeUnknownOption(ContextAgentAgents);

  it("reads the bridge's whole list of the agents at work", () => {
    assert.deepEqual(
      Option.getOrNull(
        decode({ sessionId: "s", agents: [{ id: "a", title: "카드 작업: 로그인" }] }),
      ),
      { sessionId: "s", agents: [{ id: "a", title: "카드 작업: 로그인" }] },
    );
    assert.deepEqual(Option.getOrNull(decode({ sessionId: "s", agents: [] })), {
      sessionId: "s",
      agents: [],
    });
    assert.isTrue(Option.isNone(decode({ sessionId: "s", agents: [{ id: "a" }] })));
  });
});

describe("context-agent approval choices", () => {
  const request = (
    options: EffectAcpSchema.RequestPermissionRequest["options"],
  ): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "s",
    toolCall: { toolCallId: "image:1", title: "OpenAI로 이미지를 만들까요?" },
    options,
  });

  it("offers the bridge's choices by the names it gave them", () => {
    assert.deepEqual(
      contextAgentApprovalOptions(
        request([
          { optionId: "allow", name: "만들기", kind: "allow_once" },
          { optionId: "reject", name: "취소", kind: "reject_once" },
        ]),
      ),
      [
        { decision: "accept", label: "만들기" },
        { decision: "decline", label: "취소" },
      ],
    );
  });

  it("offers always only when the bridge keeps it", () => {
    assert.deepEqual(
      contextAgentApprovalOptions(
        request([
          { optionId: "allow", name: "이번만 허용", kind: "allow_once" },
          { optionId: "always", name: "항상 허용", kind: "allow_always" },
          { optionId: "reject", name: "취소", kind: "reject_once" },
        ]),
      ).map(({ decision, label }) => `${decision}:${label}`),
      ["accept:이번만 허용", "acceptForSession:항상 허용", "decline:취소"],
    );
  });

  it("names each choice by the option T3 answers with, and leaves out one it cannot name", () => {
    assert.deepEqual(
      contextAgentApprovalOptions(
        request([
          { optionId: "allow", name: "  ", kind: "allow_once" },
          { optionId: "once", name: "이번 한 번 허용", kind: "allow_once" },
          { optionId: "always", name: "항상 허용", kind: "allow_always" },
          { optionId: "forever", name: "계속 허용", kind: "allow_always" },
          { optionId: "", name: "거부", kind: "reject_once" },
          { optionId: "never", name: "항상 거부", kind: "reject_always" },
        ]),
      ),
      [{ decision: "acceptForSession", label: "항상 허용" }],
    );
  });
});
