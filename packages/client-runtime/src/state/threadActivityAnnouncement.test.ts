import {
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2RunStatus,
} from "@t3tools/contracts";
import { DateTime } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  nextThreadAnnouncement,
  offeredPromptSuggestion,
  type ThreadActivitySnapshot,
  type ThreadAnnouncementMemory,
} from "./threadActivityAnnouncement.ts";

const firstRun = RunId.make("run-1");
const secondRun = RunId.make("run-2");

const idle = (
  runId: RunId | null,
  runStatus: ThreadActivitySnapshot["runStatus"],
): ThreadActivitySnapshot => ({ status: "idle", requestId: null, runId, runStatus });
const busy = (
  status: Exclude<ThreadActivitySnapshot["status"], "idle"> = "working",
  runId: RunId | null = secondRun,
  runStatus: ThreadActivitySnapshot["runStatus"] = "running",
  requestId: string | null = status === "working" ? null : "request-1",
): ThreadActivitySnapshot => ({ status, requestId, runId, runStatus });

function speak(snapshots: ReadonlyArray<ThreadActivitySnapshot>) {
  let memory: ThreadAnnouncementMemory | null = null;
  const spoken: string[] = [];
  for (const snapshot of snapshots) {
    const result = nextThreadAnnouncement(memory, snapshot);
    memory = result.memory;
    if (result.announcement !== null) spoken.push(result.announcement);
  }
  return spoken;
}

describe("nextThreadAnnouncement", () => {
  it("follows a turn from start to finish", () => {
    expect(
      speak([idle(firstRun, "completed"), busy(), busy(), idle(secondRun, "completed")]),
    ).toEqual(["Working", "Done"]);
  });

  it("stays silent when a thread opens mid-turn or after one", () => {
    expect(speak([idle(firstRun, "completed"), idle(firstRun, "completed")])).toEqual([]);
    expect(speak([busy(), busy()])).toEqual([]);
  });

  it("announces each request once without repeating that work resumed", () => {
    expect(
      speak([
        busy(),
        busy("approval"),
        busy("approval"),
        busy(),
        busy("input"),
        idle(secondRun, "completed"),
      ]),
    ).toEqual(["Needs approval", "Needs your input", "Done"]);
  });
});

const run = (id: RunId, ordinal: number, status: OrchestrationV2RunStatus): OrchestrationV2Run => ({
  id,
  threadId: ThreadId.make("thread-1"),
  ordinal,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  providerThreadId: null,
  userMessageId: MessageId.make("message-1"),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(ordinal * 1000),
  startedAt: DateTime.makeUnsafe(ordinal * 1000),
  completedAt: DateTime.makeUnsafe(ordinal * 1000 + 500),
  checkpointId: null,
  contextHandoffId: null,
});

describe("offeredPromptSuggestion", () => {
  const suggestion = { runId: firstRun, text: "Run the tests" };
  const latest = (runId: RunId, status: OrchestrationV2RunStatus) => ({
    runId,
    status,
    startedAt: "2026-01-01T00:00:00.000Z",
  });

  it("offers the suggestion again once a rewind rolls back the stopped run after it", () => {
    const runs = [run(firstRun, 1, "completed"), run(secondRun, 2, "rolled_back")];
    expect(offeredPromptSuggestion(suggestion, latest(secondRun, "rolled_back"), runs)).toBe(
      suggestion,
    );
  });

  it("hides the suggestion when the rewind rolled back its own run", () => {
    const runs = [run(firstRun, 1, "rolled_back"), run(secondRun, 2, "rolled_back")];
    expect(offeredPromptSuggestion(suggestion, latest(secondRun, "rolled_back"), runs)).toBeNull();
  });

  it("waits for detail to show the rollback before offering it", () => {
    const runs = [run(firstRun, 1, "completed"), run(secondRun, 2, "interrupted")];
    expect(offeredPromptSuggestion(suggestion, latest(secondRun, "rolled_back"), runs)).toBeNull();
  });
});
