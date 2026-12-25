import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t2code/contracts/orchestrationV2";
import {
  SpaceBlockId,
  SpaceCommentError,
  SpaceLimitExceededError,
  SpaceNotFoundError,
  SpaceValidationError,
  SpacesUnavailableError,
  type SpaceActor,
  type SpacePageRevisionEntry,
} from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { translatableError } from "../errors/translatable.ts";
import type { ComposerProjectCandidate, ComposerThreadCandidate } from "../composerThreadItems.ts";
import {
  SpaceAskTargetMemory,
  draftPageTitle,
  resolveSpaceAskTarget,
  spaceActorLabel,
  spaceAgentChanges,
  spaceAskActionLabel,
  spaceAskErrorMessage,
  spaceLatestEdit,
  spacePageSessionReasonLabel,
  spacePageSessionStatus,
  spacePageSessionStatusLabel,
  withSeenRevision,
} from "./agent.ts";

const environmentId = EnvironmentId.make("env");
const block = (id: string) => SpaceBlockId.make(id);
const agentA: SpaceActor = { kind: "agent", threadId: ThreadId.make("thread-a") };
const agentB: SpaceActor = { kind: "agent", label: "Outside client" };
const entry = (
  revision: number,
  actor: SpaceActor | null,
  blockIds: string[],
  blockCount = blockIds.length,
): SpacePageRevisionEntry => ({
  revision,
  createdAt: "2026-12-01T00:00:00.000Z",
  actor,
  blockIds: blockIds.map(block),
  blockCount,
});

describe("spaceAgentChanges", () => {
  it("unions the blocks of agent revisions newer than the base and ignores the rest", () => {
    const changes = spaceAgentChanges(
      [
        entry(9, { kind: "user" }, ["user-block"]),
        entry(8, agentA, ["a", "b"]),
        entry(7, agentB, ["b", "c"]),
        entry(6, null, ["unknown"]),
        entry(6, { kind: "agent", label: "Google Drive", sync: true }, ["synced"], 80),
        entry(5, agentA, ["old"]),
      ],
      5,
    );
    expect([...changes.blockIds].sort()).toEqual(["a", "b", "c"]);
    expect(changes.many).toBe(false);
    expect(changes.agents).toEqual([agentA, agentB]);
  });

  it("says many when an agent revision touched more blocks than it kept ids for", () => {
    expect(spaceAgentChanges([entry(4, agentA, ["a"], 80)], 0).many).toBe(true);
    expect(spaceAgentChanges([entry(4, agentA, ["a"], 80)], 4).many).toBe(false);
  });

  it("is empty when nothing is newer than the base", () => {
    const changes = spaceAgentChanges([entry(3, agentA, ["a"])], 3);
    expect(changes.blockIds.size).toBe(0);
    expect(changes.agents).toEqual([]);
  });
});

describe("spaceLatestEdit", () => {
  it("returns the newest entry only when it produced the current revision", () => {
    const newest = entry(4, { kind: "user" }, []);
    expect(spaceLatestEdit({ revision: 4, entries: [newest, entry(3, null, [])] })).toBe(newest);
    expect(spaceLatestEdit({ revision: 5, entries: [newest] })).toBeNull();
    expect(spaceLatestEdit({ revision: 0, entries: [] })).toBeNull();
  });
});

describe("spaceActorLabel", () => {
  it("names the user, the provider, the client label or a generic agent", () => {
    expect(spaceActorLabel({ kind: "user" }, {})).toBe("you");
    expect(spaceActorLabel(agentA, { providerName: "Claude" })).toBe("Claude");
    expect(spaceActorLabel(agentB, {})).toBe("Outside client");
    expect(spaceActorLabel(agentB, { providerName: "  " })).toBe("Outside client");
    expect(spaceActorLabel({ kind: "agent" }, {})).toBe("an agent");
    expect(spaceActorLabel({ kind: "agent", label: "  " }, {})).toBe("an agent");
  });
});

const shell = (
  status: OrchestrationV2RunStatus,
  over: { hasPendingApprovals?: boolean; hasPendingUserInput?: boolean } = {},
) => ({
  latestRun: {
    runId: RunId.make("run"),
    status,
    requestedAt: null,
    startedAt: null,
    completedAt: null,
    assistantMessageId: null,
  },
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  ...over,
});

describe("spacePageSessionStatus", () => {
  it("maps run states the way comment dispatch does", () => {
    const expected = {
      queued: "queued",
      preparing: "running",
      starting: "running",
      running: "running",
      waiting: "running",
      completed: "done",
      failed: "failed",
      interrupted: "cancelled",
      cancelled: "cancelled",
      rolled_back: "cancelled",
    } as const;
    for (const run of Object.keys(expected) as OrchestrationV2RunStatus[]) {
      expect(spacePageSessionStatus(shell(run))).toBe(expected[run]);
    }
  });

  it("needs input while an approval or question is pending, whatever the run says", () => {
    expect(spacePageSessionStatus(shell("running", { hasPendingApprovals: true }))).toBe(
      "needs_input",
    );
    expect(spacePageSessionStatus(shell("waiting", { hasPendingUserInput: true }))).toBe(
      "needs_input",
    );
  });

  it("is unknown without a loaded shell or a run", () => {
    expect(spacePageSessionStatus(undefined)).toBe("unknown");
    expect(
      spacePageSessionStatus({
        latestRun: null,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
      }),
    ).toBe("unknown");
  });

  it("labels every status", () => {
    expect(
      (["queued", "running", "needs_input", "done", "failed", "cancelled", "unknown"] as const).map(
        (status) => spacePageSessionStatusLabel(status),
      ),
    ).toEqual(["Queued", "Working", "Needs input", "Done", "Failed", "Stopped", "Status unknown"]);
  });
});

describe("spacePageSessionReasonLabel", () => {
  it("joins reasons in a fixed order", () => {
    expect(spacePageSessionReasonLabel(["asked", "edited"])).toBe(
      "Edited this page, Asked about this page",
    );
    expect(spacePageSessionReasonLabel(["referenced"])).toBe("Referenced in chat");
  });

  it("drops the chat mention once the session was asked or sent a comment", () => {
    expect(spacePageSessionReasonLabel(["referenced", "asked"])).toBe("Asked about this page");
    expect(spacePageSessionReasonLabel(["comment", "referenced"])).toBe("Comment sent");
  });
});

describe("spaceAskActionLabel", () => {
  it("labels every action", () => {
    expect(
      (["improve", "shorten", "fix_grammar", "summarize", "translate", "draft"] as const).map(
        (action) => spaceAskActionLabel(action),
      ),
    ).toEqual(["Improve", "Shorten", "Fix grammar", "Summarize", "Translate", "Draft"]);
  });
});

const threadShell = (
  id: string,
  updatedAt: string,
  over: Partial<ComposerThreadCandidate> = {},
): ComposerThreadCandidate => ({
  environmentId,
  id: ThreadId.make(id),
  title: `Thread ${id}`,
  branch: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt,
  latestUserMessageAt: null,
  opens: null,
  archivedAt: null,
  lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  ...over,
});
const project = (
  id: string,
  over: Partial<ComposerProjectCandidate> = {},
): ComposerProjectCandidate => ({
  id: ProjectId.make(id),
  environmentId,
  title: id,
  workspaceRoot: `/work/${id}`,
  archivedAt: null,
  ...over,
});

describe("resolveSpaceAskTarget", () => {
  const shells = [
    threadShell("old", "2026-11-01T00:00:00.000Z"),
    threadShell("new", "2026-11-02T00:00:00.000Z"),
  ];
  const projects = [project("p1"), project("p2")];
  const resolve = (remembered: SpaceAskTargetMemory | undefined, over = {}) =>
    resolveSpaceAskTarget({ remembered, shells, projects, environmentId, ...over });

  it("keeps a remembered session that is still listed", () => {
    const remembered = { [environmentId]: { kind: "thread", threadId: ThreadId.make("old") } };
    expect(resolve(remembered as SpaceAskTargetMemory)).toEqual({
      kind: "thread",
      threadId: "old",
    });
  });

  it("drops a remembered session that is archived, unknown or another environment's", () => {
    const remembered = (threadId: string) =>
      ({
        [environmentId]: { kind: "thread", threadId: ThreadId.make(threadId) },
      }) as SpaceAskTargetMemory;
    const archived = [threadShell("old", "2026-11-01T00:00:00.000Z", { archivedAt: "x" })];
    expect(resolve(remembered("old"), { shells: archived })).toEqual({
      kind: "new",
      projectId: "p1",
    });
    expect(resolve(remembered("gone"))).toEqual({ kind: "thread", threadId: "new" });
    const elsewhere = [
      threadShell("old", "2026-11-01T00:00:00.000Z", {
        environmentId: EnvironmentId.make("other"),
      }),
    ];
    expect(resolve(remembered("old"), { shells: elsewhere })).toEqual({
      kind: "new",
      projectId: "p1",
    });
  });

  it("keeps a remembered project, and drops one that is gone, archived or scratch", () => {
    const remembered = (projectId: string) =>
      ({
        [environmentId]: { kind: "new", projectId: ProjectId.make(projectId) },
      }) as SpaceAskTargetMemory;
    expect(resolve(remembered("p2"), { shells: [] })).toEqual({ kind: "new", projectId: "p2" });
    expect(resolve(remembered("gone"), { shells: [] })).toEqual({ kind: "new", projectId: "p1" });
    const archived = [project("p2", { archivedAt: "x" }), project("p3")];
    expect(resolve(remembered("p2"), { shells: [], projects: archived })).toEqual({
      kind: "new",
      projectId: "p3",
    });
    const scratch = [project("p2", { isScratch: true })];
    expect(resolve(remembered("p2"), { shells: [], projects: scratch })).toBeNull();
  });

  it("falls back to the newest session, then the first project, then nothing", () => {
    expect(resolve(undefined)).toEqual({ kind: "thread", threadId: "new" });
    expect(resolve(undefined, { shells: [] })).toEqual({ kind: "new", projectId: "p1" });
    expect(resolve(undefined, { shells: [], projects: [] })).toBeNull();
  });

  it("ignores another environment's memory", () => {
    const remembered = {
      [EnvironmentId.make("other")]: { kind: "thread", threadId: ThreadId.make("old") },
    } as SpaceAskTargetMemory;
    expect(resolve(remembered)).toEqual({ kind: "thread", threadId: "new" });
  });
});

describe("SpaceAskTargetMemory", () => {
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(SpaceAskTargetMemory));
  it("decodes the stored map and refuses a malformed one", () => {
    expect(
      decode(
        JSON.stringify({
          env: { kind: "thread", threadId: "t" },
          other: { kind: "new", projectId: "p" },
        }),
      )._tag,
    ).toBe("Some");
    expect(decode(JSON.stringify({ env: { kind: "thread" } }))._tag).toBe("None");
    expect(decode("not json")._tag).toBe("None");
  });
});

describe("withSeenRevision", () => {
  it("records a revision and moves the key to the newest position", () => {
    const next = withSeenRevision({ a: 1, b: 2 }, "a", 9);
    expect(next).toEqual({ a: 9, b: 2 });
    expect(Object.keys(next)).toEqual(["b", "a"]);
  });

  it("keeps only the most recent keys", () => {
    let seen: Record<string, number> = {};
    for (let index = 0; index < 5; index++) seen = withSeenRevision(seen, `k${index}`, index, 3);
    expect(Object.keys(seen)).toEqual(["k2", "k3", "k4"]);
    seen = withSeenRevision(seen, "k2", 7, 3);
    expect(Object.keys(seen)).toEqual(["k3", "k4", "k2"]);
  });

  it("does not change its input", () => {
    const input = { a: 1 };
    withSeenRevision(input, "b", 2);
    expect(input).toEqual({ a: 1 });
  });
});

describe("draftPageTitle", () => {
  it("uses the first non-empty line, clipped to 80 characters", () => {
    expect(draftPageTitle("\n  Plan the launch  \nwith more detail")).toBe("Plan the launch");
    expect(Array.from(draftPageTitle("x".repeat(200)))).toHaveLength(80);
    expect(draftPageTitle("   \n ")).toBe("");
  });

  it("fits the title byte limit by whole characters", () => {
    const title = draftPageTitle("é".repeat(60), 40);
    expect(new TextEncoder().encode(JSON.stringify(title)).length).toBeLessThanOrEqual(40);
    expect(title).toMatch(/^é+$/);
  });
});

describe("spaceAskErrorMessage", () => {
  it("maps the reused comment reasons to ask copy, never the comment message", () => {
    for (const reason of [
      "thread_archived",
      "thread_not_found",
      "project_not_found",
      "no_default_model",
      "dispatch_failed",
    ] as const) {
      const message = spaceAskErrorMessage(new SpaceCommentError({ reason }));
      expect(message).not.toBe(new SpaceCommentError({ reason }).message);
      expect(message.toLowerCase()).not.toContain("comment");
    }
    expect(spaceAskErrorMessage(new SpaceCommentError({ reason: "thread_archived" }))).toBe(
      "That session is archived. Choose another.",
    );
  });

  it("maps page, limit, validation and capability failures", () => {
    expect(spaceAskErrorMessage(new SpaceNotFoundError({ entity: "page", id: "p" }))).toBe(
      "This page or block no longer exists.",
    );
    expect(
      spaceAskErrorMessage(
        new SpaceLimitExceededError({ limit: "maxTitleBytes", actual: 9, maximum: 8 }),
      ),
    ).toBe("That request is too long or not valid.");
    expect(spaceAskErrorMessage(new SpaceValidationError({ reason: "invalid_input" }))).toBe(
      "That request is too long or not valid.",
    );
    expect(spaceAskErrorMessage(new SpacesUnavailableError({ stage: "settings" }))).toBe(
      "This server can't ask agents about pages.",
    );
    expect(spaceAskErrorMessage(translatableError(msg("Marked text.")))).toBe("Marked text.");
    expect(spaceAskErrorMessage(new Error("boom"))).toBe(
      "Couldn't send this to the session. Try again.",
    );
  });
});
