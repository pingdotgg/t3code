import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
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
        [{ files: [], repositories: [{ relativePath: "lib", files: turn(["parser.ts"]).files }] }],
        "parser.ts",
      ),
    ).toMatchObject({ path: "lib/parser.ts" });
  });

  it("ignores repositories outside the thread folder for both matching and truncation", () => {
    const older = turn(["demo/math.ts"]);
    const files = turn(["math.ts"]).files;
    const filesTotal = { count: 2, additions: 0, deletions: 0 };
    const outside = (relativePath: string | undefined, cwd?: string, truncated = false) => ({
      ...(relativePath === undefined ? {} : { relativePath }),
      ...(cwd === undefined ? {} : { cwd }),
      files,
      ...(truncated ? { filesTotal } : {}),
    });

    expect(
      findLatestTurnChangingFile(
        [{ files: [], repositories: [outside("..", "/work")] }],
        "../math.ts",
      ),
    ).toBeNull();
    expect(
      findLatestTurnChangingFile(
        [{ files: [], repositories: [outside("..", "/work")] }],
        "math.ts",
      ),
    ).toBeNull();

    for (const repo of [
      outside("..", "/work", true),
      outside("../sibling", "/work/sibling", true),
      outside(undefined, "D:\\other", true),
      outside("/other", "/other", true),
      outside("D:/other", "D:\\other", true),
      outside("d:\\other", "d:\\other", true),
      outside("..\\sibling", "C:\\work\\sibling", true),
      outside("\\other", "\\other", true),
    ]) {
      expect(
        findLatestTurnChangingFile([older, { files: [], repositories: [repo] }], "math.ts"),
      ).toEqual({ summary: older, path: "demo/math.ts" });
    }

    const withOutsideTruncated = {
      ...older,
      repositories: [outside("../sibling", "/work/sibling", true)],
    };
    expect(findLatestTurnChangingFile([withOutsideTruncated], "math.ts")).toEqual({
      summary: withOutsideTruncated,
      path: "demo/math.ts",
    });

    expect(
      findLatestTurnChangingFile(
        [
          {
            files: [],
            repositories: [
              { relativePath: String.raw`\\repo`, cwd: String.raw`/work/task/\\repo`, files },
            ],
          },
        ],
        "math.ts",
      ),
    ).toMatchObject({ path: String.raw`\\repo/math.ts` });
    expect(
      findLatestTurnChangingFile(
        [{ files: [], repositories: [{ relativePath: "..api", cwd: "/work/task/..api", files }] }],
        "math.ts",
      ),
    ).toMatchObject({ path: "..api/math.ts" });
    expect(
      findLatestTurnChangingFile(
        [older, { files: [], repositories: [{ relativePath: "lib", files: [], filesTotal }] }],
        "math.ts",
      ),
    ).toBeNull();
  });
});
