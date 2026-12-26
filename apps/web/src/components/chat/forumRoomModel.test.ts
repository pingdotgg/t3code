import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SwarmTeam } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  buildForumMessagePresentation,
  buildForumParticipants,
  formatElapsedCompact,
  resolveForumParticipantStatuses,
  type ForumMessage,
} from "./forumRoomModel";

const roomId = ThreadId.make("forum:room:abc123");
const parentId = ThreadId.make("parent-thread");
const helium = {
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "gemini-helium",
  options: [{ id: "thought_level", value: "high" }],
};
const neon = {
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "gemini-4-neon",
  options: [{ id: "thought_level", value: "high" }],
};

const roster: SwarmTeam = {
  mode: "forum",
  kind: "code",
  pool: [],
  autoSize: false,
  skills: [],
  sources: [],
  evaluation: "none",
  synthesis: false,
  helpers: [
    { id: "h1", role: "Reality check", instructions: "", target: helium },
    { id: "h2", role: "Alternative", instructions: "", target: neon },
    { id: "h3", role: "Next step", instructions: "", target: helium },
  ],
  forum: {
    chair: neon,
    evaluator: "decision",
    autonomous: false,
    maxPosts: 8,
  },
};

function makeMessage(
  id: string,
  seq: number,
  kind: ForumMessage["forum"]["kind"],
  author: string,
  text: string,
  extra?: Partial<ForumMessage["forum"]> & { createdBy?: "user" | "agent" },
): ForumMessage {
  const { createdBy = "agent", ...forumExtra } = extra ?? {};
  const now = DateTime.makeUnsafe(1_000 + seq * 1_000);
  return {
    id: MessageId.make(id),
    threadId: roomId,
    nodeId: null,
    runId: null,
    streaming: false,
    createdAt: now,
    updatedAt: now,
    attachments: [],
    creationSource: "server",
    createdBy,
    role: createdBy === "user" ? "user" : "assistant",
    text,
    forum: {
      sequence: seq,
      kind,
      author: ThreadId.make(author),
      requestId: `req-${seq}`,
      ...forumExtra,
    },
  };
}

function makeShell(
  id: string,
  overrides: Partial<OrchestrationV2ThreadShell>,
): OrchestrationV2ThreadShell {
  const now = DateTime.makeUnsafe(2_000);
  return {
    id: ThreadId.make(id),
    projectId: "proj-1" as OrchestrationV2ThreadShell["projectId"],
    title: "All Hands peer",
    branch: null,
    worktreePath: null,
    providerInstanceId: helium.instanceId,
    modelSelection: helium,
    runtimeMode: "full-access",
    interactionMode: "plan",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(id),
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    createdBy: "agent",
    creationSource: "server",
    deletedAt: null,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    ...overrides,
  };
}

describe("forumRoomModel", () => {
  it("builds deterministic peer IDs matching ForumService.participants", () => {
    const participants = buildForumParticipants(roomId, roster);
    expect(participants.map((p) => [p.id, p.role, p.roleLabel, p.isDecision])).toEqual([
      ["forum:peer:abc123:0", "member", "Reality check", false],
      ["forum:peer:abc123:1", "member", "Alternative", false],
      ["forum:peer:abc123:2", "member", "Next step", false],
      ["forum:peer:abc123:3", "chair", "Chair", false],
      ["forum:room:abc123", "evaluator", "Evaluator", true],
    ]);
  });

  it("tracks concurrent typing, starting, queued, evaluating, posted, and failed states", () => {
    const participants = buildForumParticipants(roomId, roster);
    const messages: ForumMessage[] = [
      makeMessage("open", 1, "open", parentId, "Compare both designs.", {
        roster,
        wakes: [
          ThreadId.make("forum:peer:abc123:0"),
          ThreadId.make("forum:peer:abc123:1"),
          ThreadId.make("forum:peer:abc123:2"),
        ],
      }),
      makeMessage(
        "p2",
        2,
        "finding",
        "forum:peer:abc123:2",
        "#2 · Member 3 · Next step · antigravity/gemini-helium · finding ↪ #1\n\nShip the small fix first.",
        {
          replyTo: 1,
          wakes: [roomId, ThreadId.make("forum:peer:abc123:3")],
        },
      ),
      makeMessage("human-3", 3, "reply", roomId, "#3 · You · reply ↪ #2\n\nKeep checking.", {
        replyTo: 2,
        createdBy: "user",
      }),
    ];

    const shells: OrchestrationV2ThreadShell[] = [
      makeShell("forum:peer:abc123:0", {
        status: "running",
        activityRunStatus: "running",
        activityRunStartedAt: DateTime.makeUnsafe(5_000),
        itemCount: 2,
      }),
      makeShell("forum:peer:abc123:1", {
        status: "failed",
        lastError: "Rate limit exceeded",
      }),
      makeShell("forum:peer:abc123:2", {
        status: "completed",
      }),
      makeShell("forum:peer:abc123:3", {
        status: "queued",
      }),
    ];

    const statuses = resolveForumParticipantStatuses(participants, messages, shells);
    expect(statuses.map((entry) => [entry.participant.roleLabel, entry.state])).toEqual([
      ["Reality check", "typing"],
      ["Alternative", "failed"],
      ["Next step", "posted"],
      ["Chair", "queued"],
      ["Evaluator", "evaluating"],
    ]);
    expect(statuses[0]?.hasOutput).toBe(true);
    expect(statuses[1]?.error).toBe("Rate limit exceeded");
  });

  it("formats Telegram message headers, strips echoed role lines, and builds reply previews", () => {
    const participants = buildForumParticipants(roomId, roster);
    const participantsById = new Map(participants.map((p) => [p.id, p]));
    const open = makeMessage("open", 1, "open", parentId, "Create a compilation of harness ideas.");
    const finding = makeMessage(
      "f1",
      2,
      "finding",
      "forum:peer:abc123:2",
      "#2 · Member 3 · Next step · antigravity/gemini-helium · thought_level: high · finding ↪ #1\n\nMember 3 · Next step\n\nVerified against release.lock.json.",
      { replyTo: 1 },
    );
    const human = makeMessage(
      "h1",
      3,
      "reply",
      roomId,
      "#3 · You · reply ↪ #2\n\nGood catch, check the footer too.",
      { replyTo: 2, createdBy: "user" },
    );
    const bySeq = new Map([
      [1, open],
      [2, finding],
      [3, human],
    ]);

    const findingView = buildForumMessagePresentation(finding, bySeq, participantsById, roomId);
    expect(findingView.senderName).toBe("Next step");
    expect(findingView.body).toBe("Verified against release.lock.json.");
    expect(findingView.replyPreview?.authorName).toBe("Topic");
    expect(findingView.replyPreview?.excerpt).toContain("Create a compilation");

    const humanView = buildForumMessagePresentation(human, bySeq, participantsById, roomId);
    expect(humanView.isHuman).toBe(true);
    expect(humanView.senderName).toBe("You");
    expect(humanView.replyPreview?.authorName).toBe("Next step");
    expect(humanView.replyPreview?.excerpt).toBe("Verified against release.lock.json.");
  });

  it("parses structured verdict fields and formats elapsed time", () => {
    const participants = buildForumParticipants(roomId, roster);
    const participantsById = new Map(participants.map((p) => [p.id, p]));
    const verdict = makeMessage(
      "v",
      4,
      "verdict",
      "forum:peer:abc123:3",
      "#4 · Chair · antigravity/gemini-4-neon · verdict ↪ #2\n\nDecision: Ship it.\n\nEvidence: Verified live.\n\nDissent: None.\n\nNext action: Build desktop.\n\nReopen if: Tests fail.",
      { replyTo: 2 },
    );
    const view = buildForumMessagePresentation(
      verdict,
      new Map([[4, verdict]]),
      participantsById,
      roomId,
    );
    expect(view.isVerdict).toBe(true);
    expect(view.verdictFields).toEqual([
      { label: "Decision", value: "Ship it." },
      { label: "Evidence", value: "Verified live." },
      { label: "Dissent", value: "None." },
      { label: "Next action", value: "Build desktop." },
      { label: "Reopen if", value: "Tests fail." },
    ]);
    expect(formatElapsedCompact(0)).toBe("0s");
    expect(formatElapsedCompact(14_900)).toBe("14s");
    expect(formatElapsedCompact(75_000)).toBe("1m 15s");
  });
});
