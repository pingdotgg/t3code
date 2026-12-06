import {
  EnvironmentId,
  ThreadId,
  type ContextAgentBoardCard,
  type ContextAgentBoardSnapshot,
} from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Slot, board } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  board: {
    snapshot: null as ContextAgentBoardSnapshot | null,
    canOperate: true,
    sent: [] as Array<unknown>,
  },
}));

vi.mock("react-native", () => ({
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <div onClick={onPress}>{children}</div>
  ),
  ScrollView: Slot,
  View: Slot,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: () => {}, navigate: () => {} }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("../../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => null,
}));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../../components/ui/Button", () => ({
  Button: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button type="button" disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("../../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../../lib/openExternalUrl", () => ({ tryOpenWebLink: async () => true }));
vi.mock("../SubagentStatusDot", () => ({ SubagentStatusDot: () => null }));
vi.mock("../../../state/contextAgentBoard", () => ({
  contextAgentBoardEnvironment: {
    board: () => "board",
    card: () => "card",
    command: "command",
  },
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: (atom: string | null) =>
    atom === "board"
      ? { isSuccess: true, data: board.snapshot, error: null }
      : { isSuccess: false, data: null, error: null },
}));
vi.mock("../../../state/session", () => ({ useEnvironmentScope: () => board.canOperate }));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: () => async (request: unknown) => {
    board.sent.push(request);
    return { _tag: "Success", value: { _tag: "DecisionAnswered" } };
  },
}));

import { ContextAgentBoardSheet } from "./ContextAgentBoardSheet";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");

const card = (
  id: string,
  status: ContextAgentBoardCard["status"],
  approval: ContextAgentBoardCard["approval"] = null,
): ContextAgentBoardCard => ({
  id,
  number: Number(id.slice(1)),
  title: `Card ${id}`,
  status,
  held: false,
  approval,
  failures: 0,
  stop: null,
  outcomes: [],
  dependsOn: [],
});

const snapshot: ContextAgentBoardSnapshot = {
  sessionId: "session",
  goalInstanceId: "goal-1",
  agents: [],
  board: {
    goal: { statement: "Ship the parser", status: "active" },
    running: true,
    paused: false,
    loop: "healthy",
    plannerStalled: false,
    targetBranch: "main",
    merge: null,
    outcomes: [],
    cards: [
      card("c1", "human_decision"),
      card("c2", "backlog", { review: { decision: "ask", reason: "It touches CI." } }),
    ],
  },
  decisions: [
    {
      requestId: "r1",
      goalInstanceId: "goal-1",
      cardId: "c1",
      factsSeq: 3,
      factsChanged: false,
      question: { _tag: "RetryExhausted", attempts: 2 },
      choices: ["requeue", "stop"],
      askedAt: "2026-12-06T10:00:00.000Z",
    },
    {
      requestId: "r2",
      goalInstanceId: "goal-1",
      cardId: "goal-merge",
      factsSeq: 1,
      factsChanged: false,
      question: { _tag: "MergeConflict", targetBranch: "main", files: ["a.ts"] },
      choices: ["resolved", "stop"],
      askedAt: "2026-12-06T10:00:00.000Z",
    },
  ],
  approvals: [
    {
      id: "a1",
      subagentId: "card-c1-g1",
      toolName: "run_command",
      detail: "rm -rf build",
      reason: "It deletes files.",
      askedBy: "review",
      askedAt: "2026-12-06T10:00:00.000Z",
    },
  ],
};

function renderSheet() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(<ContextAgentBoardSheet route={{ params: { environmentId, threadId } }} />),
  );
  return {
    container,
    buttons: () => [...container.querySelectorAll("button")].map((button) => button.textContent),
    press: (label: string) =>
      act(async () => {
        [...container.querySelectorAll("button")]
          .find((button) => button.textContent === label)
          ?.click();
      }),
    unmount: () => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it("answers a card's decision on its row and a merge's under Waiting for you", async () => {
  board.snapshot = snapshot;
  board.canOperate = true;
  board.sent = [];
  const sheet = renderSheet();
  try {
    // The merge's decision has no card row, so it waits with the tool call above the cards.
    const waiting = [...sheet.container.querySelectorAll("div")].find(
      (element) => element.firstChild?.textContent === "Waiting for you",
    );
    expect(waiting?.textContent).toContain("Merging your branch into the Goal branch conflicted");
    expect(waiting?.textContent).toContain("rm -rf build");
    expect(waiting?.textContent).not.toContain("Every attempt of the card failed");
    expect(sheet.buttons()).toEqual(
      expect.arrayContaining([
        "I resolved it; merge again",
        "Allow",
        "Deny",
        "Approve",
        "Cancel card",
        "Try again",
      ]),
    );

    await sheet.press("Try again");
    expect(board.sent).toEqual([
      {
        environmentId,
        input: {
          threadId,
          command: {
            _tag: "AnswerDecision",
            requestId: "r1",
            goalInstanceId: "goal-1",
            cardId: "c1",
            factsSeq: 3,
            kind: "RetryExhausted",
            choice: "requeue",
          },
        },
      },
    ]);
  } finally {
    sheet.unmount();
  }
});

it("shows a read-only client what waits, without the answers", () => {
  board.snapshot = snapshot;
  board.canOperate = false;
  const sheet = renderSheet();
  try {
    expect(sheet.container.textContent).toContain("Every attempt of the card failed");
    expect(sheet.container.textContent).toContain(
      "The reviewer asks you to decide: It touches CI.",
    );
    expect(sheet.container.textContent).toContain("rm -rf build");
    expect(sheet.buttons()).toEqual([]);
  } finally {
    sheet.unmount();
  }
});
