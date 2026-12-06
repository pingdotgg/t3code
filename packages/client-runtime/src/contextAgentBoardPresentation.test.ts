import {
  EnvironmentId,
  ThreadId,
  type ContextAgentBoardAgent,
  type ContextAgentBoardCard,
  type ContextAgentGoalBoard,
} from "@t3tools/contracts";
import { mFallback as m } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  boardWaitingCount,
  cardCurrentAgent,
  createGoalAttentionGate,
  decisionChoiceLabel,
  goalBoardState,
  groupBoardCards,
} from "./contextAgentBoardPresentation.ts";

const card = (
  id: string,
  status: ContextAgentBoardCard["status"],
  approval: ContextAgentBoardCard["approval"] = null,
): ContextAgentBoardCard => ({
  id,
  number: Number(id.slice(1)),
  title: id,
  status,
  held: false,
  approval,
  failures: 0,
  stop: null,
  outcomes: [],
  dependsOn: [],
});

it("groups cards that wait for a person first and done ones last, each in Plan order", () => {
  const groups = groupBoardCards([
    card("c1", "done"),
    card("c2", "in_progress"),
    card("c3", "backlog", { review: null }),
    card("c4", "backlog"),
    card("c5", "human_decision"),
    card("c6", "verify"),
    card("c7", "blocked"),
    card("c8", "ready"),
    card("c9", "done"),
    card("c10", "backlog"),
  ]);
  expect(groups.map((group) => [group.key, group.cards.map(({ id }) => id)])).toEqual([
    ["human_decision", ["c5"]],
    ["approval", ["c3"]],
    ["blocked", ["c7"]],
    ["in_progress", ["c2"]],
    ["verify", ["c6"]],
    ["ready", ["c8"]],
    ["backlog", ["c4", "c10"]],
    ["done", ["c1", "c9"]],
  ]);
  expect(groupBoardCards([])).toEqual([]);
});

const board = (overrides: Partial<ContextAgentGoalBoard>): ContextAgentGoalBoard => ({
  goal: { statement: "Ship it", status: "active" },
  running: true,
  paused: false,
  loop: "healthy",
  plannerStalled: false,
  targetBranch: null,
  merge: null,
  outcomes: [],
  cards: [],
  ...overrides,
});

it("names the Goal's state: an ended Goal before a pause, a pause before the loop", () => {
  expect(goalBoardState(board({}))).toBe("running");
  expect(goalBoardState(board({ running: false }))).toBe("not_running");
  expect(goalBoardState(board({ paused: true }))).toBe("paused");
  expect(goalBoardState(board({ goal: { statement: "Ship it", status: "paused" } }))).toBe(
    "paused",
  );
  expect(
    goalBoardState(board({ paused: true, goal: { statement: "Ship it", status: "completed" } })),
  ).toBe("done");
  expect(goalBoardState(board({ goal: { statement: "Ship it", status: "failed" } }))).toBe(
    "stopped",
  );
});

const agent = (
  id: string,
  status: ContextAgentBoardAgent["status"],
  startedAt: string,
  cardId: string | null = "c1",
): ContextAgentBoardAgent => ({
  id,
  name: id,
  role: "card",
  cardId,
  cardTitle: null,
  status,
  startedAt,
  endedAt: status === "running" ? null : startedAt,
});

it("links a card to its running agent, or else its latest one", () => {
  const first = agent("g1", "failed", "2026-12-06T10:00:00.000Z");
  const second = agent("g2", "running", "2026-12-06T11:00:00.000Z");
  const other = agent("g3", "running", "2026-12-06T12:00:00.000Z", "c2");
  expect(cardCurrentAgent(card("c1", "in_progress"), [first, second, other])?.id).toBe("g2");
  const third = agent("g4", "completed", "2026-12-06T13:00:00.000Z");
  expect(cardCurrentAgent(card("c1", "done"), [first, third])?.id).toBe("g4");
  expect(cardCurrentAgent(card("c9", "backlog"), [first])).toBeNull();
});

it("counts decisions, cards waiting for approval and agents' tool calls as waiting", () => {
  expect(boardWaitingCount(null)).toBe(0);
  const snapshot = {
    sessionId: "session",
    goalInstanceId: "goal-1",
    agents: [],
  };
  // A server older than the waits leaves them out.
  expect(boardWaitingCount(snapshot)).toBe(0);
  expect(
    boardWaitingCount({
      ...snapshot,
      board: {
        goal: null,
        running: true,
        paused: false,
        loop: "healthy",
        plannerStalled: false,
        targetBranch: null,
        merge: null,
        outcomes: [],
        cards: [card("c1", "backlog", { review: null }), card("c2", "human_decision")],
      },
      decisions: [
        {
          requestId: "r1",
          goalInstanceId: "goal-1",
          cardId: "c2",
          factsSeq: 1,
          factsChanged: false,
          question: { _tag: "RetryExhausted", attempts: 2 },
          choices: ["requeue", "stop"],
          askedAt: "2026-12-06T10:00:00.000Z",
        },
      ],
      approvals: [
        {
          id: "a1",
          subagentId: "card-c3-g1",
          toolName: "run_command",
          detail: "ls",
          reason: "Unsure.",
          askedBy: "review",
          askedAt: "2026-12-06T10:00:00.000Z",
        },
      ],
    }),
  ).toBe(3);
});

it("words an answer by what it does for its kind of decision", () => {
  expect(m(decisionChoiceLabel("IntegrationConflict", "resolved"))).toBe(
    "I resolved it; check again",
  );
  expect(m(decisionChoiceLabel("MergeConflict", "resolved"))).toBe("I resolved it; merge again");
  expect(m(decisionChoiceLabel("MergeConflict", "stop"))).toBe("Stop merging by itself");
  expect(m(decisionChoiceLabel("RetryExhausted", "stop"))).toBe("Stop the card");
});

const attention = (key: string, threadId = "thread") => ({
  threadId: ThreadId.make(threadId),
  threadTitle: "Ship the parser",
  reason: "decision" as const,
  key,
});

it("tells the same waits of a thread once, though the subscription reads them again", () => {
  const isNew = createGoalAttentionGate();
  const here = EnvironmentId.make("here");
  const there = EnvironmentId.make("there");
  expect(isNew(here, attention("decision:r1"))).toBe(true);
  // The subscription's last value again, as after a reconnect.
  expect(isNew(here, attention("decision:r1"))).toBe(false);
  expect(isNew(here, attention("decision:r2"))).toBe(true);
  expect(isNew(here, attention("decision:r1", "other"))).toBe(true);
  expect(isNew(there, attention("decision:r1"))).toBe(true);
});
