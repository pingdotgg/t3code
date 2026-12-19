import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import * as Contracts from "./index.ts";
import {
  canTransitionCouncilSession,
  CouncilAddFindingInput,
  CouncilAddParticipantInput,
  CouncilAppendMessageInput,
  CouncilBackforthInput,
  CouncilCreateSessionInput,
  CouncilEvent,
  CouncilEventType,
  CouncilFinding,
  CouncilFindingDisposition,
  CouncilFindingSeverity,
  CouncilHandoffDecision,
  CouncilHandoffInput,
  CouncilLoopApprovePlanInput,
  CouncilLoopResolveInput,
  CouncilLoopStartInput,
  CouncilMessage,
  CouncilMode,
  CouncilParticipant,
  CouncilParticipantRole,
  CouncilParticipantStatus,
  CouncilResolveHandoffInput,
  CouncilSession,
  CouncilSessionSnapshot,
  CouncilSessionStatus,
  isCouncilSessionTerminal,
} from "./council.ts";

const NOW = "2026-12-19T00:00:00.000Z";

const decodeCouncilMode = Schema.decodeSync(CouncilMode);
const decodeUnknownCouncilMode = Schema.decodeUnknownSync(CouncilMode);
const decodeSessionStatus = Schema.decodeSync(CouncilSessionStatus);
const decodeUnknownSessionStatus = Schema.decodeUnknownSync(CouncilSessionStatus);
const decodeParticipantRole = Schema.decodeSync(CouncilParticipantRole);
const decodeUnknownParticipantRole = Schema.decodeUnknownSync(CouncilParticipantRole);
const decodeParticipantStatus = Schema.decodeSync(CouncilParticipantStatus);
const decodeUnknownParticipantStatus = Schema.decodeUnknownSync(CouncilParticipantStatus);
const decodeFindingSeverity = Schema.decodeSync(CouncilFindingSeverity);
const decodeUnknownFindingSeverity = Schema.decodeUnknownSync(CouncilFindingSeverity);
const decodeFindingDisposition = Schema.decodeSync(CouncilFindingDisposition);
const decodeUnknownFindingDisposition = Schema.decodeUnknownSync(CouncilFindingDisposition);
const decodeEventType = Schema.decodeSync(CouncilEventType);
const decodeUnknownEventType = Schema.decodeUnknownSync(CouncilEventType);
const decodeParticipant = Schema.decodeSync(CouncilParticipant);
const decodeMessage = Schema.decodeSync(CouncilMessage);
const decodeFinding = Schema.decodeSync(CouncilFinding);
const decodeCreateSessionInput = Schema.decodeSync(CouncilCreateSessionInput);
const decodeUnknownCreateSessionInput = Schema.decodeUnknownSync(CouncilCreateSessionInput);
const decodeAddParticipantInput = Schema.decodeSync(CouncilAddParticipantInput);
const decodeAddFindingInput = Schema.decodeSync(CouncilAddFindingInput);
const decodeAppendMessageInput = Schema.decodeSync(CouncilAppendMessageInput);
const decodeBackforthInput = Schema.decodeSync(CouncilBackforthInput);
const decodeHandoffInput = Schema.decodeSync(CouncilHandoffInput);
const decodeHandoffDecision = Schema.decodeUnknownSync(CouncilHandoffDecision);
const decodeResolveHandoffInput = Schema.decodeSync(CouncilResolveHandoffInput);
const decodeLoopStartInput = Schema.decodeSync(CouncilLoopStartInput);
const decodeLoopApprovePlanInput = Schema.decodeSync(CouncilLoopApprovePlanInput);
const decodeLoopResolveInput = Schema.decodeSync(CouncilLoopResolveInput);
const decodeEvent = Schema.decodeSync(CouncilEvent);

describe("council contracts", () => {
  it("re-exports Council schemas from the root contracts barrel", () => {
    expect(Contracts.CouncilMode).toBe(CouncilMode);
    expect(Contracts.CouncilSession).toBe(CouncilSession);
    expect(Contracts.CouncilSessionSnapshot).toBe(CouncilSessionSnapshot);
    expect(Contracts.canTransitionCouncilSession).toBe(canTransitionCouncilSession);
  });

  it.each(["ask", "backforth", "handoff", "loop"] as const)("decodes council mode %s", (mode) => {
    expect(decodeCouncilMode(mode)).toBe(mode);
  });

  it.each(["back_and_forth", "hand_off", "Ask", ""])("rejects invalid council mode %j", (mode) => {
    expect(() => decodeUnknownCouncilMode(mode)).toThrow();
  });

  it.each([
    {
      label: "session status",
      decode: decodeSessionStatus as (value: string) => string,
      decodeUnknown: decodeUnknownSessionStatus as (value: unknown) => unknown,
      values: ["created", "running", "waiting_approval", "completed", "failed", "cancelled"],
    },
    {
      label: "participant role",
      decode: decodeParticipantRole as (value: string) => string,
      decodeUnknown: decodeUnknownParticipantRole as (value: unknown) => unknown,
      values: ["host", "reviewer", "builder", "inspector"],
    },
    {
      label: "participant status",
      decode: decodeParticipantStatus as (value: string) => string,
      decodeUnknown: decodeUnknownParticipantStatus as (value: unknown) => unknown,
      values: ["pending", "ready", "running", "completed", "failed", "cancelled"],
    },
    {
      label: "finding severity",
      decode: decodeFindingSeverity as (value: string) => string,
      decodeUnknown: decodeUnknownFindingSeverity as (value: unknown) => unknown,
      values: ["high", "medium", "low"],
    },
    {
      label: "finding disposition",
      decode: decodeFindingDisposition as (value: string) => string,
      decodeUnknown: decodeUnknownFindingDisposition as (value: unknown) => unknown,
      values: ["pending", "accepted", "rejected", "deferred"],
    },
    {
      label: "event type",
      decode: decodeEventType as (value: string) => string,
      decodeUnknown: decodeUnknownEventType as (value: unknown) => unknown,
      values: [
        "session.created",
        "session.status_changed",
        "participant.created",
        "participant.status_changed",
        "message.created",
        "finding.created",
        "finding.disposition_changed",
      ],
    },
  ])(
    "validates $label literals and rejects unknown values",
    ({ decode, decodeUnknown, values }) => {
      for (const value of values) {
        expect(decode(value)).toBe(value);
      }
      expect(() => decodeUnknown("unknown")).toThrow();
    },
  );

  it("enforces session lifecycle transitions and terminal states", () => {
    expect(canTransitionCouncilSession("created", "running")).toBe(true);
    expect(canTransitionCouncilSession("created", "waiting_approval")).toBe(false);
    expect(canTransitionCouncilSession("running", "waiting_approval")).toBe(true);
    expect(canTransitionCouncilSession("waiting_approval", "running")).toBe(true);
    expect(canTransitionCouncilSession("waiting_approval", "completed")).toBe(true);
    for (const status of ["completed", "failed", "cancelled"] as const) {
      expect(isCouncilSessionTerminal(status)).toBe(true);
      expect(canTransitionCouncilSession(status, "running")).toBe(false);
    }
  });

  it("handles nullable and optional fields and preserves exact message content", () => {
    const participant = decodeParticipant({
      participantId: "p-1",
      sessionId: "s-1",
      role: "reviewer",
      providerInstanceId: null,
      modelId: null,
      threadId: null,
      status: "pending",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(participant.providerInstanceId).toBeNull();
    expect(participant.modelId).toBeNull();
    expect(participant.threadId).toBeNull();

    const message = decodeMessage({
      messageId: "m-1",
      sessionId: "s-1",
      participantId: "p-1",
      round: 0,
      content: "  keep exact\n  whitespace  ",
      metadata: null,
      createdAt: NOW,
    });
    expect(message.content).toBe("  keep exact\n  whitespace  ");
    expect(message.metadata).toBeNull();

    const finding = decodeFinding({
      findingId: "f-1",
      sessionId: "s-1",
      participantId: null,
      severity: "high",
      path: null,
      evidence: "line 10",
      proposedFix: "guard null",
      disposition: "pending",
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(finding.participantId).toBeNull();
    expect(finding.path).toBeNull();

    const createInput = decodeCreateSessionInput({
      projectId: "proj-1",
      hostThreadId: "thread-1",
      mode: "ask",
      title: "Review PR",
    });
    expect(createInput.idempotencyKey).toBeUndefined();
    expect(createInput.initialHost).toBeUndefined();

    const addParticipant = decodeAddParticipantInput({
      sessionId: "s-1",
      role: "host",
    });
    expect(addParticipant.providerInstanceId).toBeUndefined();

    const addFinding = decodeAddFindingInput({
      sessionId: "s-1",
      severity: "low",
      evidence: "minor issue",
      proposedFix: "rename",
    });
    expect(addFinding.participantId).toBeUndefined();
  });

  it("rejects negative or non-integer rounds and missing required fields", () => {
    for (const badRound of [-1, 1.5]) {
      expect(() =>
        decodeAppendMessageInput({
          sessionId: "s-1",
          participantId: "p-1",
          round: badRound,
          content: "hello",
        }),
      ).toThrow();
    }

    expect(() =>
      decodeUnknownCreateSessionInput({
        projectId: "proj-1",
        mode: "ask",
        title: "Missing hostThreadId",
      }),
    ).toThrow();

    expect(() =>
      decodeEvent({
        eventId: "e-1",
        sessionId: "s-1",
        sequence: 0,
        type: "session.created",
        payload: {},
        occurredAt: NOW,
      }),
    ).toThrow();
  });

  it("validates CouncilBackforthInput participant count and maxRounds bounds", () => {
    const model = { instanceId: "codex", model: "gpt-5" };
    expect(
      decodeBackforthInput({
        projectId: "proj-1",
        hostThreadId: "thread-1",
        title: "Debate",
        question: "Compare options",
        participants: [{ modelSelection: model }, { modelSelection: model }],
        maxRounds: 3,
      }).maxRounds,
    ).toBe(3);

    expect(() =>
      decodeBackforthInput({
        projectId: "proj-1",
        hostThreadId: "thread-1",
        title: "Too few",
        question: "Compare",
        participants: [{ modelSelection: model }],
      }),
    ).toThrow();

    for (const badRounds of [0, 11]) {
      expect(() =>
        decodeBackforthInput({
          projectId: "proj-1",
          hostThreadId: "thread-1",
          title: "Bad rounds",
          question: "Compare",
          participants: [{ modelSelection: model }, { modelSelection: model }],
          maxRounds: badRounds,
        }),
      ).toThrow();
    }
  });

  it("validates CouncilHandoffInput and CouncilResolveHandoffInput schemas", () => {
    const model = { instanceId: "codex", model: "gpt-5" };
    const handoff = decodeHandoffInput({
      projectId: "proj-1",
      hostThreadId: "thread-1",
      title: "Build feature",
      task: "Add retry guard",
      baseRef: "main",
      builderModelSelection: model,
      startFromOrigin: true,
    });
    expect(handoff.baseRef).toBe("main");
    expect(handoff.startFromOrigin).toBe(true);

    expect(() =>
      decodeHandoffInput({
        projectId: "proj-1",
        hostThreadId: "thread-1",
        title: "Build feature",
        task: "Add retry guard",
        baseRef: "   ",
        builderModelSelection: model,
      }),
    ).toThrow();

    expect(decodeHandoffDecision("approve")).toBe("approve");
    expect(decodeHandoffDecision("reject")).toBe("reject");
    expect(() => decodeHandoffDecision("merge")).toThrow();

    const resolve = decodeResolveHandoffInput({
      sessionId: "ho-1",
      decision: "approve",
      note: "Looks good",
      expectedRevision: 3,
    });
    expect(resolve.decision).toBe("approve");
    expect(resolve.expectedRevision).toBe(3);
  });

  it("validates CouncilLoop input schemas", () => {
    const model = { instanceId: "codex", model: "gpt-5" };
    const start = decodeLoopStartInput({
      projectId: "proj-1",
      hostThreadId: "thread-1",
      title: "Loop task",
      task: "Implement guarded cache",
      plannerModelSelection: model,
      reviewerModelSelection: model,
    });
    expect(start.title).toBe("Loop task");

    const approve = decodeLoopApprovePlanInput({
      sessionId: "loop-1",
      decision: "approve",
      planSha256: "abc123",
      baseRef: "main",
      builderModelSelection: model,
      inspectorModelSelection: model,
    });
    expect(approve.decision).toBe("approve");

    const rejectPlan = decodeLoopApprovePlanInput({
      sessionId: "loop-1",
      decision: "reject",
      note: "Missing edge case",
    });
    expect(rejectPlan.decision).toBe("reject");

    const resolve = decodeLoopResolveInput({
      sessionId: "loop-1",
      decision: "approve",
      inspectionSha256: "def456",
    });
    expect(resolve.decision).toBe("approve");
  });
});
