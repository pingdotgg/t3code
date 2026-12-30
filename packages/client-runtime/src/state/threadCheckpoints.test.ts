import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { v2MessageRow, v2Now, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  canEditStoppedPromptDirectly,
  deriveThreadCheckpointSummaries,
  findLatestTurnChangingFile,
} from "./threadCheckpoints.ts";

function checkpoint(
  run: string,
  overrides: Partial<OrchestrationV2Checkpoint> = {},
): OrchestrationV2Checkpoint {
  return {
    id: CheckpointId.make(`checkpoint-${run}`),
    threadId: ThreadId.make("thread"),
    scopeId: CheckpointScopeId.make("scope"),
    runId: RunId.make(run),
    nodeId: NodeId.make(`node-${run}`),
    parentCheckpointId: null,
    ordinalWithinScope: 1,
    appRunOrdinal: 1,
    ref: CheckpointRef.make(`ref-${run}`),
    status: "ready",
    files: [],
    capturedAt: DateTime.makeUnsafe("2026-10-26T09:30:00.123+11:00"),
    ...overrides,
  };
}

function message(
  run: string,
  id: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(id),
    threadId: ThreadId.make("thread"),
    runId: RunId.make(run),
    nodeId: null,
    role: "assistant",
    text: "Answer",
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: DateTime.makeUnsafe("2026-10-26T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-10-26T00:00:00.000Z"),
    ...overrides,
  };
}

describe("canEditStoppedPromptDirectly", () => {
  const run = {
    id: RunId.make("stopped"),
    threadId: v2ThreadShell.id,
    ordinal: 2,
    providerInstanceId: v2ThreadShell.providerInstanceId,
    modelSelection: v2ThreadShell.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("prompt"),
    rootNodeId: null,
    activeAttemptId: null,
    status: "interrupted" as const,
    requestedAt: v2Now,
    startedAt: v2Now,
    completedAt: DateTime.add(v2Now, { minutes: 1 }),
    checkpointId: null,
    contextHandoffId: null,
  };
  const prompt = { ...v2MessageRow("prompt", 1).item, runId: run.id };
  const stoppedAt = run.completedAt;
  const stop = {
    id: TurnItemId.make("stop"),
    threadId: run.threadId,
    runId: run.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 3,
    status: "completed" as const,
    title: "Interrupt requested",
    type: "run_interrupt_request" as const,
    message: "Stopped by user",
    startedAt: stoppedAt,
    completedAt: stoppedAt,
    updatedAt: stoppedAt,
  };
  const projection = { runs: [run], turnItems: [prompt, stop], checkpoints: [] };
  const direct = (input: Parameters<typeof canEditStoppedPromptDirectly>[0]) =>
    canEditStoppedPromptDirectly(input, 1, run.userMessageId);

  it("allows editing after a long wait or reasoning alone, only for a user stop", () => {
    const thought = {
      ...stop,
      id: TurnItemId.make("thought"),
      ordinal: 2,
      type: "reasoning" as const,
      text: "Considering the request",
      streaming: false,
    };
    expect(direct(projection)).toBe(true);
    expect(direct({ ...projection, turnItems: [prompt, thought, stop] })).toBe(true);
    expect(direct({ ...projection, turnItems: [prompt] })).toBe(false);
    const reply = {
      ...thought,
      type: "assistant_message" as const,
      messageId: MessageId.make("reply"),
    };
    expect(direct({ ...projection, turnItems: [prompt, reply, stop] })).toBe(false);
  });

  it("requires confirmation if a rewind would discard another turn, a tool call or file changes", () => {
    const later = {
      ...run,
      id: RunId.make("later"),
      ordinal: 3,
      userMessageId: MessageId.make("later"),
    };
    expect(direct({ ...projection, runs: [run, later] })).toBe(false);
    const command = {
      ...stop,
      id: TurnItemId.make("command"),
      ordinal: 2,
      type: "command_execution" as const,
      input: "git status",
    };
    expect(direct({ ...projection, turnItems: [prompt, command, stop] })).toBe(false);
    const changed = checkpoint("stopped", {
      appRunOrdinal: run.ordinal,
      files: [{ path: "a.ts", kind: "modified", additions: 1, deletions: 0 }],
    });
    expect(direct({ ...projection, checkpoints: [changed] })).toBe(false);
  });
});

describe("deriveThreadCheckpointSummaries", () => {
  it("preserves checkpoint order, status, file references and ISO dates while filtering null keys and stale turns", () => {
    const files = Object.freeze([
      { path: "src/one.ts", kind: "modified", additions: 10, deletions: 2 },
    ]);
    const eligible = ["error", "missing", "ready"].map((status, index) =>
      checkpoint(`run-${index}`, {
        status: status as OrchestrationV2Checkpoint["status"],
        appRunOrdinal: 4 - index,
        files,
      }),
    );
    const checkpoints = Object.freeze([
      checkpoint("no-ordinal", { appRunOrdinal: null }),
      checkpoint("reverted", { status: "stale", appRunOrdinal: 5, files }),
      ...eligible.slice(0, 2),
      checkpoint("no-run", { runId: null }),
      ...eligible.slice(2),
    ]);
    const summaries = deriveThreadCheckpointSummaries({ checkpoints, messages: [] });

    expect(summaries).toEqual(
      eligible.map((entry) => ({
        checkpointId: entry.id,
        scopeId: entry.scopeId,
        runId: entry.runId,
        checkpointTurnCount: entry.appRunOrdinal,
        checkpointRef: entry.ref,
        status: entry.status,
        files,
        assistantMessageId: null,
        completedAt: "2026-10-25T22:30:00.123Z",
      })),
    );
    for (const summary of summaries) expect(summary.files).toBe(files);
  });

  it("selects the last assistant in array order across interleaved runs and duplicate checkpoints", () => {
    const newer = DateTime.makeUnsafe("2026-10-26T01:00:00.000Z");
    const messages = Object.freeze([
      message("a", "newer-timestamp", { createdAt: newer, updatedAt: newer }),
      message("b", "b-first"),
      message("a", "last-in-array"),
      message("b", "b-last"),
      message("a", "user-tail", { role: "user" }),
      message("a", "system-tail", { role: "system" }),
      message("a", "unscoped-tail", { runId: null }),
    ]);
    const summaries = deriveThreadCheckpointSummaries({
      checkpoints: [checkpoint("b"), checkpoint("a"), checkpoint("b", { appRunOrdinal: 3 })],
      messages,
    });

    expect(summaries.map((summary) => summary.assistantMessageId)).toEqual([
      "b-last",
      "last-in-array",
      "b-last",
    ]);
    expect(messages.map((entry) => entry.id)).toEqual([
      "newer-timestamp",
      "b-first",
      "last-in-array",
      "b-last",
      "user-tail",
      "system-tail",
      "unscoped-tail",
    ]);
  });

  it.each([1_000])(
    "visits message run metadata at most once for %i eligible checkpoints",
    (count) => {
      let metadataVisits = 0;
      const messages = Array.from({ length: count }, (_, index) => [
        message(`run-${index}`, `user-${index}`, { role: "user" }),
        message(`run-${index}`, `assistant-${index}`),
      ])
        .flat()
        .concat(message("active-run", "active-assistant"))
        .map((entry) => ({
          ...entry,
          get runId() {
            metadataVisits++;
            return entry.runId;
          },
          get text(): string {
            throw new Error("Checkpoint summaries must not read message bodies");
          },
        }));
      const summaries = deriveThreadCheckpointSummaries({
        checkpoints: Array.from({ length: count }, (_, index) => checkpoint(`run-${index}`)),
        messages,
      });

      expect(summaries.map((summary) => summary.assistantMessageId)).toEqual(
        Array.from({ length: count }, (_, index) => `assistant-${index}`),
      );
      expect(metadataVisits).toBeLessThanOrEqual(messages.length);
    },
  );
});

describe("findLatestTurnChangingFile", () => {
  const turn = (paths: ReadonlyArray<string>, truncated = false) => ({
    files: paths.map((path) => ({ path, kind: "modified", additions: 1, deletions: 0 })),
    ...(truncated ? { filesTotal: { count: paths.length + 1, additions: 0, deletions: 0 } } : {}),
  });

  it("finds a path or a unique bare name in the latest turn, never past an unclear one", () => {
    const older = turn(["demo/math.ts", "src/a/user.ts"]);
    const newer = turn(["lib/repo/parser.ts"]);
    expect(findLatestTurnChangingFile([older, newer], "demo/math.ts")).toEqual({
      summary: older,
      path: "demo/math.ts",
    });
    expect(findLatestTurnChangingFile([older, newer], "math.ts")?.path).toBe("demo/math.ts");
    expect(findLatestTurnChangingFile([older, newer], "./demo/math.ts")?.path).toBe("demo/math.ts");
    expect(findLatestTurnChangingFile([older, newer], "lib/math.ts")).toBeNull();
    expect(
      findLatestTurnChangingFile([older, turn(["a/user.ts", "b/user.ts"])], "user.ts"),
    ).toBeNull();
    expect(findLatestTurnChangingFile([older, turn(["x.ts"], true)], "math.ts")).toBeNull();
    expect(
      findLatestTurnChangingFile(
        [
          {
            files: [],
            repositories: [
              { cwd: "/work/task/lib", relativePath: "lib", files: turn(["parser.ts"]).files },
            ],
          },
        ],
        "parser.ts",
      ),
    ).toMatchObject({ path: "lib/parser.ts" });
  });

  it("ignores repositories outside the thread folder for both matching and truncation", () => {
    const older = turn(["demo/math.ts"]);
    const outside = (relativePath: string, truncated = false) => ({
      files: [],
      repositories: [{ cwd: "/work", relativePath, ...turn(["math.ts"], truncated) }],
    });

    expect(findLatestTurnChangingFile([outside("..")], "../math.ts")).toBeNull();
    expect(findLatestTurnChangingFile([outside("..")], "math.ts")).toBeNull();
    for (const relativePath of ["..", "../sibling"]) {
      expect(findLatestTurnChangingFile([older, outside(relativePath, true)], "math.ts")).toEqual({
        summary: older,
        path: "demo/math.ts",
      });
    }
  });
});
