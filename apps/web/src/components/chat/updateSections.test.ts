// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../../session-logic";
import {
  deriveMessagesTimelineRows,
  deriveMessagesTimelineRowsWithState,
  timelineTurnFoldRunIdsByEntryId,
  type MessagesTimelineRowsInput,
} from "./MessagesTimeline.logic";
import { updateHeadline } from "@t3tools/client-runtime/work-log/update-sections";
import { mSource } from "gt-react";

const time = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const report = (name: string) =>
  `${name} found two problems in the cleanup. The first is a missing check before a folder is ` +
  `removed, and the second is a label that never updates once the scan has finished.`;

const message = (
  id: string,
  run: string,
  second: number,
  text = id,
  role: "user" | "assistant" = "assistant",
  extra: object = {},
): TimelineEntry => ({
  kind: "message",
  id,
  createdAt: time(second),
  message: {
    id: MessageId.make(id),
    role,
    text,
    runId: RunId.make(run),
    createdAt: time(second),
    updatedAt: time(second),
    streaming: false,
    ...extra,
  },
});
const work = (id: string, run: string, second: number, item?: object): TimelineEntry => ({
  kind: "work",
  id,
  createdAt: time(second),
  entry: {
    id,
    runId: RunId.make(run),
    createdAt: time(second),
    label: id,
    tone: "info",
    ...(item ? { itemType: "notification" as const, projectedItem: { item } as never } : {}),
  },
});
const agent = (id: string, run: string, second: number, status = "completed"): TimelineEntry => ({
  kind: "event",
  id: `agent-${id}`,
  createdAt: time(second),
  projectedItem: {
    item: {
      id: `agent-${id}`,
      type: "subagent",
      runId: run,
      status,
      subagentId: id,
      childThreadId: `${id}-thread`,
    },
  } as never,
});
const wake = (id: string, run: string, second: number, outcome = "completed") =>
  work(`wake-${id}`, run, second, {
    type: "notification",
    runId: run,
    source: { kind: "delegated_task", taskIds: [id] },
    outcome,
  });
const prompt = message("prompt", "r0", 0, "Review it", "user");

function present(
  timelineEntries: TimelineEntry[],
  {
    run,
    working = false,
    ...rest
  }: { run: string; working?: boolean } & Partial<MessagesTimelineRowsInput>,
) {
  return deriveMessagesTimelineRows({
    timelineEntries,
    latestRun: {
      runId: RunId.make(run),
      status: working ? "running" : "completed",
      startedAt: null,
      completedAt: working ? null : time(59),
    },
    isWorking: working,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    ...rest,
  });
}
const ids = (rows: ReturnType<typeof present>) => rows.map((row) => row.id);
const label = (rows: ReturnType<typeof present>) =>
  rows.flatMap((row) => (row.kind === "turn-fold" ? [row.label] : []));

/** One launch, then each agent finishing on its own and waking the thread for a reply. */
function council(count: number, status = "completed") {
  const names = Array.from({ length: count }, (_, index) => `a${index + 1}`);
  return [
    prompt,
    work("launch", "r0", 1),
    ...names.map((name) => agent(name, "r0", 2, status)),
    message("started", "r0", 3, "The reviewers are running."),
    ...names.flatMap((name, index) => [
      wake(name, `r${index + 1}`, 10 + index * 4),
      work(`read-${name}`, `r${index + 1}`, 11 + index * 4),
      message(`reply-${name}`, `r${index + 1}`, 12 + index * 4, report(name)),
    ]),
  ];
}

describe("one answer at a time", () => {
  it.each([1, 2, 3, 4, 10])("keeps only the newest answer of %i staggered subagents", (count) => {
    const rows = present(council(count), { run: `r${count}` });
    expect(ids(rows)).toEqual(["prompt", "turn-fold:r0", `reply-a${count}`]);
    expect(label(rows)).toEqual([`${count} earlier ${count === 1 ? "update" : "updates"}`]);
  });

  it("replaces a short answer with a short note, and keeps a long report beside it", () => {
    const withNote = (answer: string) => [
      ...council(1).slice(0, -1),
      message("answer", "r1", 20, answer),
      message("note", "r2", 30, "Still waiting on a2."),
    ];
    const shown = (answer: string) =>
      ids(present(withNote(answer), { run: "r2" })).filter(
        (id) => id === "answer" || id === "note",
      );
    expect(shown(report("a1"))).toEqual(["note"]);
    expect(shown(report("a1").repeat(3))).toEqual(["answer", "note"]);
  });

  it("swaps answers only once the streaming one says something", () => {
    const entries = council(2).slice(0, -1);
    const input = (text: string): MessagesTimelineRowsInput => ({
      timelineEntries: [
        ...entries,
        message("reply-a2", "r2", 30, text, "assistant", { streaming: true }),
      ],
      isWorking: true,
      runningRunId: RunId.make("r2"),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const progress = deriveMessagesTimelineRowsWithState(input("Checking"));
    expect(ids(progress.rows)).toEqual(expect.arrayContaining(["reply-a1", "reply-a2"]));
    const answer = deriveMessagesTimelineRowsWithState(input(report("a2")), progress);
    expect(ids(answer.rows)).not.toContain("reply-a1");
  });

  it("opens every earlier reply and its work from one disclosure", () => {
    const entries = council(3);
    const rows = present(entries, { run: "r3", expandedRunIds: new Set([RunId.make("r0")]) });
    expect(rows.find((row) => row.kind === "turn-fold")).toMatchObject({
      headline: "a2 found two problems in the cleanup.",
      createdAt: time(16),
    });
    expect(ids(rows)).toEqual(
      expect.arrayContaining(["started", "reply-a1", "reply-a2", "reply-a3"]),
    );
    expect(ids(rows).some((id) => id.includes("read-a1"))).toBe(true);
  });

  it("keeps a newer question's answer when a command from the previous prompt finishes", () => {
    const command = work("launch", "r0", 1, {
      type: "command_execution",
      input: "vp test run",
      runId: "r0",
    });
    const notice = work("done", "r2", 5, {
      type: "notification",
      runId: "r2",
      source: { kind: "command" },
      outcome: "completed",
      summary: 'Command "vp test run" finished',
    });
    const finish = [message("answer", "r0", 4), notice, message("results", "r2", 6)];
    expect(ids(present([prompt, command, ...finish], { run: "r2" }))).not.toContain("answer");
    const question = message("question", "r1", 3, "What changed?", "user");
    const rows = present(
      [
        prompt,
        command,
        question,
        message("new-answer", "r1", 4),
        notice,
        message("results", "r2", 6),
      ],
      { run: "r2" },
    );
    expect(ids(rows)).toEqual(expect.arrayContaining(["new-answer", "results"]));
  });

  it("starts a new answer at every message of the user", () => {
    const entries = [
      ...council(2),
      message("steer", "r2", 40, "Also check the footer", "user", { inputIntent: "steer" }),
      message("footer", "r2", 45, report("The footer")),
    ];
    expect(ids(present(entries, { run: "r2" }))).toEqual([
      "prompt",
      "turn-fold:r0",
      "reply-a2",
      "steer",
      "footer",
    ]);
  });

  it("keeps the answer to a question when a subagent from before it reports", () => {
    const entries = [
      ...council(2).slice(0, -3),
      message("question", "q", 30, "What is a pool?", "user"),
      message("answer", "q", 31, report("A pool")),
      wake("a2", "r2", 35),
      message("reply-a2", "r2", 36, report("a2")),
    ];
    const shown = ids(present(entries, { run: "r2" }));
    expect(shown).toContain("answer");
    expect(shown).toContain("reply-a2");
  });

  it("maps a folded reply to the line that opens it", () => {
    const input: MessagesTimelineRowsInput = {
      timelineEntries: council(3),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    };
    const runId = timelineTurnFoldRunIdsByEntryId(input, mSource).get("reply-a1");
    const rows = present(council(3), {
      run: "r3",
      expandedRunIds: new Set([runId!]),
    });
    expect(ids(rows)).toContain("reply-a1");
  });
});

it.each([
  ["## Round 7\n\nAll good.", "Round 7"],
  ["**Opus** approved [PR #12](https://x.dev/12). Gemini is next.", "Opus approved PR #12."],
  ["- `scan_all` passes v1.2 now", "scan_all passes v1.2 now"],
  ["```ts\nconst a = 1;\n```", "const a = 1;"],
])("names an update by its first sentence: %j", (markdown, headline) => {
  expect(updateHeadline(markdown)).toBe(headline);
});
