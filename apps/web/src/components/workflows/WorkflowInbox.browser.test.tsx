import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import {
  EnvironmentId,
  WorkflowRequestError,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunReference,
  type WorkflowRunSubject,
} from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { WorkflowInbox } from "./WorkflowInbox";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "./workflowPane.logic";

const environmentId = EnvironmentId.make("laptop");
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
const run = (runId: string, title: string): WorkflowRun => ({
  runId,
  workflow: "issue-triage",
  version: 1,
  title,
  status: "waiting",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(0),
  endedAt: null,
});
const question = (runId: string, minute: number): WorkflowQuestion => ({
  runId,
  name: "triage",
  request: { title: `${runId}: bug or intended?`, choices: ["Bug", "Intended"] },
  askedAt: at(minute),
  thread: null,
});

const state = vi.hoisted(() => ({
  live: { query: "live" },
  snapshot: { workflows: [], runs: [], questions: [] } as {
    workflows: ReadonlyArray<unknown>;
    runs: ReadonlyArray<unknown>;
    questions: ReadonlyArray<unknown>;
  },
  /** Runs the list leaves out, as the server reads one on its own. */
  unlisted: {} as Record<string, { run: unknown; questions: ReadonlyArray<unknown> }>,
  /** Set when reading a run on its own fails other than with the server's answer. */
  lookupError: null as string | null,
  commands: [] as Array<unknown>,
  fail: null as string | null,
  references: {} as Record<string, ReadonlyArray<unknown>>,
  // What the live subscription says once an answer lands.
  onAnswer: null as (() => void) | null,
  // Holds the answer's reply until it settles, as on a slow connection.
  reply: null as Promise<void> | null,
}));
const canOperate = Atom.make(true);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => state.live) as never,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) =>
        target.input) as never,
      answerWorkflowQuestion: {
        ...actual.serverEnvironment.answerWorkflowQuestion,
        permissionAtom: () => canOperate,
      },
    },
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => {
    const answered = (data: unknown) => ({ data, error: null, isPending: false, refresh: vi.fn() });
    if (request === null) return answered(null);
    if (request === state.live) return answered(state.snapshot);
    const runId = (request as { runId?: string }).runId ?? "";
    if (state.snapshot.runs.some((listed) => (listed as { runId?: string }).runId === runId)) {
      return answered({ run: null, steps: [], references: state.references[runId] ?? [] });
    }
    // A run the list leaves out is read on its own; the server has no run a stale link names.
    const unlisted = state.unlisted[runId];
    if (unlisted !== undefined) {
      return answered({ ...unlisted, steps: [], references: state.references[runId] ?? [] });
    }
    const message = `Workflow run ${runId} was not found.`;
    return {
      data: null,
      error: state.lookupError ?? message,
      failure:
        state.lookupError === null ? new WorkflowRequestError({ message }) : new Error("offline"),
      isPending: false,
      refresh: vi.fn(),
    };
  }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (value: { readonly input: unknown }) => {
    state.commands.push(value.input);
    if (state.fail === null) state.onAnswer?.();
    const result =
      state.fail === null
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.fail({ problem: state.fail }));
    return (state.reply ?? Promise.resolve()).then(() => result);
  }) as never,
}));
// Doubles for the Issues and Pull requests pages' own views: no tracker is read or written.
vi.mock("../issue/IssueDetailPanel", () => ({
  IssueDetailPanel: ({ reference }: { readonly reference: { scope: string; key: string } }) => (
    <div>
      <p>{`Issue view ${reference.scope}#${reference.key}`}</p>
      <button type="button">Close issue</button>
    </div>
  ),
}));
vi.mock("../pullRequest/PullRequestDetailPanel", () => ({
  PullRequestDetailPanel: ({
    reference,
  }: {
    readonly reference: { repository: string; number: number };
  }) => (
    <div>
      <p>{`Pull request view ${reference.repository}#${reference.number}`}</p>
      {/* The real view keeps its composer mounted as a non-modal popup. */}
      <div role="dialog" aria-label="Pull request composer" />
    </div>
  ),
}));
vi.mock("./WorkflowThreadPane", () => ({
  default: () => null,
  WorkflowThreadTabLabel: () => "Agent",
  useOpenThreadPage: () => vi.fn(),
}));
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: (() => new Map()) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId | null) =>
    id === environmentId ? { environmentId, label: "Laptop" } : null) as never,
}));
// The run detail is the Runs view's own; here only where it shows and how it comes back matters.
vi.mock(import("./WorkflowRunFeed"), async (original) => ({
  ...(await original()),
  WorkflowRunFeed: (({
    node,
    onDecide,
    context,
    referencesAfter,
  }: {
    readonly node: { readonly run: { readonly title: string } };
    readonly onDecide?: () => void;
    readonly context?: React.ReactNode;
    readonly referencesAfter?: React.ReactNode;
  }) => (
    <div>
      {context}
      <p>{`Run detail ${node.run.title}`}</p>
      {referencesAfter}
      <button type="button" onClick={() => onDecide?.()}>
        Go to decision
      </button>
    </div>
  )) as never,
}));
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { readonly text: string }) => <div>{text}</div>,
}));

async function desktop() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await browserPage.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => browserPage.viewport(width, height) };
}

const selectedRow = () => document.querySelector("[role=option][aria-selected=true]")?.textContent;

/** Fresh mock state for each test, before it sets its own. */
function setup() {
  state.unlisted = {};
  state.lookupError = null;
  state.commands = [];
  state.fail = null;
  state.references = {};
  state.onAnswer = null;
  state.reply = null;
}

describe("WorkflowInbox", () => {
  it("answers only on confirm, stays put on failure, advances on success, and ends clear", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [question("a", 1), question("b", 2)],
    };
    state.commands = [];
    state.fail = "This question is no longer open";
    await using screen = await render(
      <WorkflowInbox
        environmentId={environmentId}
        scope="needs-you"
        selectedRunId={null}
        runOpen={false}
        onOpenRunDetail={vi.fn()}
        onCloseRunDetail={vi.fn()}
        onOpenRun={vi.fn()}
        shownTab={null}
        onOpenReference={vi.fn()}
        onCloseLinked={vi.fn()}
        onOpenThread={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />,
    );
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();

    // A number arms the choice; nothing is sent until Enter.
    await userEvent.keyboard("1");
    expect(state.commands).toEqual([]);
    await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();

    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByText("This question is no longer open", { exact: false }))
      .toBeVisible();
    expect(selectedRow()).toContain("#1 Crash");

    state.fail = null;
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    // The answered row keeps its place, showing what was said.
    expect(document.querySelector("[role=option]")?.textContent).toContain("Bug");

    await screen.getByRole("button", { name: /Intended/ }).click();
    await expect.element(screen.getByText("Queue clear.")).toBeVisible();
    expect(state.commands).toEqual([
      { runId: "a", name: "triage", choice: "Bug" },
      { runId: "a", name: "triage", choice: "Bug" },
      { runId: "b", name: "triage", choice: "Intended" },
    ]);
  });
});

const issueSubject: WorkflowRunSubject = {
  kind: "issue",
  key: "acme/widgets#101",
  address: { projectId: "p1", tracker: "github", scope: "acme/widgets", key: "101" },
  title: "Crash on start",
  url: "https://example.com/acme/widgets/issues/101",
};
const pullRequestSubject: WorkflowRunSubject = {
  kind: "pullRequest",
  key: "acme/widgets#7",
  address: { projectId: "p1", repository: "acme/widgets", number: 7 },
  title: "Fix the crash",
  url: "https://example.com/acme/widgets/pull/7",
};
const touched = (subject: WorkflowRunSubject): WorkflowRunReference => ({
  ...subject,
  state: "open",
  steps: [],
  origin: "step",
});

/** The Workflows page's part: the pane state the address holds. */
function QueueWithPane({
  deepLink = null,
  linkTo = null,
  scope: initialScope = "needs-you",
  pane: initialPane = {},
}: {
  readonly deepLink?: string | null;
  /** A run a link followed later names, as from a notification. */
  readonly linkTo?: string | null;
  readonly scope?: "needs-you" | "all";
  readonly pane?: WorkflowPaneState;
}) {
  const [pane, setPane] = useState<WorkflowPaneState>(initialPane);
  const [runId, setRunId] = useState<string | null>(deepLink);
  const [runOpen, setRunOpen] = useState(false);
  const [scope, setScope] = useState(initialScope);
  return (
    <div className="flex h-[700px] flex-col">
      {/* The page's scope switch drops the run from the address, as this does. */}
      <button
        type="button"
        onClick={() => {
          setScope(scope === "all" ? "needs-you" : "all");
          setRunId(null);
        }}
      >
        Switch scope
      </button>
      <button type="button" onClick={() => setRunId(linkTo)}>
        Follow link
      </button>
      <WorkflowInbox
        environmentId={environmentId}
        scope={scope}
        selectedRunId={runId}
        runOpen={runOpen}
        onOpenRunDetail={(next) => {
          setRunId(next);
          setRunOpen(true);
        }}
        onCloseRunDetail={() => setRunOpen(false)}
        onOpenRun={vi.fn()}
        shownTab={activeWorkflowPaneTab(pane)}
        onOpenReference={(next, reference) => {
          setPane(toggleWorkflowPaneTab(next === runId ? pane : {}, reference));
          setRunId(next);
        }}
        onCloseLinked={() => setPane({})}
        onOpenThread={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />
    </div>
  );
}

describe("WorkflowInbox linked items", () => {
  it("opens an issue and a pull request in the app's views and comes back to the same place", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [
        { ...run("a", "#101 Crash on start"), subject: issueSubject },
        { ...run("b", "PR #7 Fix the crash"), subject: pullRequestSubject },
        run("c", "Nightly report"),
      ],
      questions: [
        {
          ...question("a", 1),
          request: {
            title: "a: bug or intended?",
            choices: ["Bug", "Intended"],
            links: [{ label: "Spec", url: "https://example.com/spec" }],
          },
        },
        question("b", 2),
        question("c", 3),
      ],
    };
    state.references = {
      a: [touched(issueSubject)],
      b: [touched(pullRequestSubject)],
    };
    state.commands = [];
    state.fail = null;
    await using screen = await render(<QueueWithPane />);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();

    // A link the app has no view for opens on the web, and says so.
    const spec = screen.getByRole("link", { name: "Spec" });
    await expect.element(spec).toHaveAttribute("target", "_blank");
    await expect.element(spec).toHaveAttribute("href", "https://example.com/spec");

    // The list takes focus as the queue opens, so its keys work at once.
    await expect.element(screen.getByRole("listbox", { name: "Questions" })).toHaveFocus();

    // Typing in a field never reaches the queue: a 1 in the filter arms no choice.
    await screen.getByRole("searchbox", { name: "Filter questions" }).fill("crash 1");
    expect(screen.getByText("Answer Bug? Press", { exact: false }).query()).toBeNull();
    await screen.getByRole("searchbox", { name: "Filter questions" }).fill("crash");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("listbox", { name: "Questions" })).toHaveFocus();
    await screen.getByRole("textbox", { name: /Reason for/ }).fill("half-written reason");
    await userEvent.keyboard("{Escape}");

    const detail = screen.getByRole("region", { name: "The picked question" });
    const before = detail.element().getBoundingClientRect();
    await userEvent.keyboard("l");
    // In place of the question, not beside it: the two panes keep their size.
    await expect
      .element(
        detail
          .getByRole("region", { name: "Linked item" })
          .getByText("Issue view acme/widgets#101"),
      )
      .toBeVisible();
    const after = detail.element().getBoundingClientRect();
    expect([after.x, after.width]).toEqual([before.x, before.width]);
    // Opened from the keyboard, the item takes focus to be read and tabbed through.
    await expect.element(detail.getByRole("region", { name: "Linked item" })).toHaveFocus();
    // The item on screen is not offered again in the question's header.
    expect(screen.getByRole("button", { name: "#101 Crash on start" }).query()).toBeNull();

    // Keys typed in the linked view are its own: a number there arms nothing, Enter sends nothing.
    // Tab goes on into the item's own controls, not back to the list.
    await userEvent.tab();
    await expect.element(screen.getByRole("button", { name: "Close issue" })).toHaveFocus();
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    expect(screen.getByText("Answer Bug? Press", { exact: false }).query()).toBeNull();

    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByText("Issue view acme/widgets#101")).not.toBeInTheDocument();
    expect(selectedRow()).toContain("#101 Crash on start");
    // Focus left in the closed view comes back to the list, where the queue's keys work.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Questions");
    await expect
      .element(screen.getByRole("searchbox", { name: "Filter questions" }))
      .toHaveValue("crash");
    await expect
      .element(screen.getByRole("textbox", { name: /Reason for/ }))
      .toHaveValue("half-written reason");

    // Open, the linked view follows the selection to the next question's pull request.
    await screen.getByRole("button", { name: "#101 Crash on start" }).click();
    await expect.element(screen.getByText("Issue view acme/widgets#101")).toBeVisible();
    // Reading goes on: J in the item moves to the next question, whose item takes focus.
    await userEvent.keyboard("j");
    await expect.element(screen.getByText("Pull request view acme/widgets#7")).toBeVisible();
    expect(selectedRow()).toContain("PR #7 Fix the crash");
    await expect.element(screen.getByRole("region", { name: "Linked item" })).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByText("Pull request view acme/widgets#7"))
      .not.toBeInTheDocument();
    await userEvent.keyboard("k");
    await expect
      .element(screen.getByRole("textbox", { name: /Reason for/ }))
      .toHaveValue("half-written reason");

    // Opened and closed from its chip, focus goes back to the chip.
    const chip = screen.getByRole("button", { name: "#101 Crash on start" });
    await chip.click();
    await expect.element(screen.getByText("Issue view acme/widgets#101")).toBeVisible();
    await screen.getByRole("button", { name: /Back to question/ }).click();
    await expect.element(screen.getByText("Issue view acme/widgets#101")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(chip.element());
    expect(state.commands).toEqual([]);
  });
});

describe("WorkflowInbox keys after ordinary clicks", () => {
  it("moves with J and K from anywhere they mean nothing else, and never decides there", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [
        { ...run("a", "#101 Crash on start"), subject: issueSubject },
        { ...run("b", "PR #7 Fix the crash"), subject: pullRequestSubject },
        run("c", "Nightly report"),
      ],
      questions: [question("a", 1), question("b", 2), question("c", 3)],
    };
    state.references = { a: [touched(issueSubject)], b: [touched(pullRequestSubject)] };
    state.commands = [];
    state.fail = null;
    // Opened on a run the address names, as after a reload or from Runs.
    await using screen = await render(<QueueWithPane deepLink="b" />);
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();

    // A plain click in the question puts focus on its scroll area; J still moves.
    await screen.getByText("b: bug or intended?").click();
    expect(document.activeElement?.closest('[aria-label="The picked question"]')).not.toBeNull();
    await userEvent.keyboard("k");
    expect(selectedRow()).toContain("#101 Crash on start");

    // On a button, J moves too.
    const openRun = screen.getByRole("button", { name: /Open run/ });
    openRun.element().focus();
    await userEvent.keyboard("j");
    expect(selectedRow()).toContain("PR #7 Fix the crash");

    // A picker keeps its letters for type-ahead.
    const kind = screen.getByRole("combobox", { name: "Order" });
    kind.element().focus();
    await userEvent.keyboard("j");
    expect(selectedRow()).toContain("PR #7 Fix the crash");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("listbox", { name: "Questions" })).toHaveFocus();

    // In the linked item, J from one of its buttons moves on, and reading goes on in the next.
    await userEvent.keyboard("k");
    await userEvent.keyboard("l");
    await screen.getByRole("button", { name: "Close issue" }).click();
    await userEvent.keyboard("j");
    await expect.element(screen.getByText("Pull request view acme/widgets#7")).toBeVisible();
    await expect.element(screen.getByRole("region", { name: "Linked item" })).toHaveFocus();
    expect(state.commands).toEqual([]);
  });
});

describe("WorkflowInbox run detail", () => {
  it("opens the run in place of the question and comes back to the same decision", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [
        { ...run("a", "#101 Crash on start"), subject: issueSubject },
        { ...run("b", "PR #7 Fix the crash"), subject: pullRequestSubject },
      ],
      questions: [
        question("a", 1),
        question("b", 2),
        {
          ...question("a", 3),
          name: "package",
          request: { title: "a: ship the build?", choices: ["Ship", "Hold"] },
        },
      ],
    };
    state.references = { a: [touched(issueSubject)], b: [touched(pullRequestSubject)] };
    state.commands = [];
    state.fail = null;
    await using screen = await render(<QueueWithPane />);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    const detail = screen.getByRole("region", { name: "The picked question" });
    const questions = screen.getByRole("listbox", { name: "Questions" });

    // A later question of the same run stays the decision, even if a filter hid it meanwhile.
    await questions.getByRole("option").nth(2).click();
    await expect.element(detail.getByText("a: ship the build?")).toBeVisible();
    await screen.getByRole("button", { name: /Open run/ }).click();
    const filter = screen.getByRole("searchbox", { name: "Filter questions" });
    await filter.fill("bug");
    await filter.fill("");
    await screen.getByRole("button", { name: /Back to decision/ }).click();
    await expect
      .element(screen.getByRole("button", { name: /Back to decision/ }))
      .not.toBeInTheDocument();
    expect(detail.getByRole("heading", { level: 3 }).element().textContent).toBe(
      "a: ship the build?",
    );
    await expect.element(detail.getByRole("button", { name: /Ship/ })).toBeVisible();

    await questions.getByRole("option").nth(0).click();
    await expect.element(detail.getByText("a: bug or intended?")).toBeVisible();
    await screen.getByRole("textbox", { name: /Reason for/ }).fill("draft kept");
    await userEvent.keyboard("{Escape}");
    const before = detail.element().getBoundingClientRect();

    // O shows the run where the question was, with the decision still below it.
    await userEvent.keyboard("o");
    await expect.element(screen.getByText("Run detail #101 Crash on start")).toBeVisible();
    await expect.element(screen.getByRole("region", { name: "The run" })).toHaveFocus();
    // One header: the run's, with the way back in it; the question's own is out of the way.
    await expect.element(screen.getByRole("button", { name: /Back to decision/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /Open run/ }).query()).toBeNull();
    const after = detail.element().getBoundingClientRect();
    expect([after.x, after.width]).toEqual([before.x, before.width]);
    await expect.element(detail.getByRole("button", { name: /Bug/ })).toBeVisible();

    // A linked item opens over the run, and Esc returns to the run, then to the decision.
    await userEvent.keyboard("l");
    await expect.element(screen.getByText("Issue view acme/widgets#101")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Back to run/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("region", { name: "The run" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByText("Run detail #101 Crash on start"))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("listbox", { name: "Questions" })).toHaveFocus();
    await expect
      .element(screen.getByRole("textbox", { name: /Reason for/ }))
      .toHaveValue("draft kept");

    // The run's own way to its decision does the same.
    await userEvent.keyboard("o");
    await screen.getByRole("button", { name: "Go to decision" }).click();
    await expect
      .element(screen.getByText("Run detail #101 Crash on start"))
      .not.toBeInTheDocument();
    expect(state.commands).toEqual([]);
  });
});

describe("WorkflowInbox selection", () => {
  it("points keyboard focus at the selected question when names differ by punctuation", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("run-1", "Checks")],
      questions: [
        { ...question("run-1", 1), name: "check.a" },
        { ...question("run-1", 2), name: "check/a" },
      ],
    };
    await using screen = await render(<QueueWithPane />);
    const listbox = screen.getByRole("listbox", { name: "Questions" }).element();
    const options = Array.from(listbox.querySelectorAll('[role="option"]'));
    expect(options).toHaveLength(2);

    listbox.focus();
    await userEvent.keyboard("{ArrowDown}");

    expect(options[1]).toHaveAttribute("aria-selected", "true");
    const activeOption = document.getElementById(
      listbox.getAttribute("aria-activedescendant") ?? "",
    );
    expect(options.findIndex((option) => option === activeOption)).toBe(1);
    expect(options[0]?.id).not.toBe(options[1]?.id);
  });

  it("stays on the run it shows when an answer reorders the list or the scope changes", async () => {
    setup();
    await using _ = await desktop();
    const waiting = (runId: string, title: string, minute: number) => ({
      ...run(runId, title),
      updatedAt: at(minute),
    });
    state.snapshot = {
      workflows: [],
      runs: [waiting("a", "#1 Older", 1), waiting("b", "#2 Newer", 5)],
      questions: [question("a", 1), question("b", 5)],
    };
    state.references = {};
    state.commands = [];
    state.fail = null;
    // The subscription closes the question, and the run moves below the one still waiting.
    state.onAnswer = () => {
      state.snapshot = {
        workflows: [],
        runs: [
          waiting("a", "#1 Older", 1),
          { ...run("b", "#2 Newer"), status: "completed", updatedAt: at(6), endedAt: at(6) },
        ],
        questions: [question("a", 1)],
      };
    };
    await using screen = await render(<QueueWithPane scope="all" />);
    // All runs lists the newest change first; Needs you the oldest question first.
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    await screen.getByRole("button", { name: "Switch scope" }).click();
    await screen.getByRole("button", { name: "Switch scope" }).click();
    expect(selectedRow()).toContain("#2 Newer");
    screen.getByRole("listbox", { name: "Runs" }).element().focus();
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Run detail #2 Newer")).toBeVisible();
    expect(selectedRow()).toContain("#2 Newer");
    state.onAnswer = null;
  });

  it("stays on the answered run when the scope changes to All runs before the reply", async () => {
    setup();
    await using _ = await desktop();
    const waiting = (runId: string, title: string, minute: number) => ({
      ...run(runId, title),
      updatedAt: at(minute),
    });
    state.snapshot = {
      workflows: [],
      runs: [waiting("a", "#1 Older", 1), waiting("b", "#2 Newer", 5)],
      questions: [question("a", 1), question("b", 5)],
    };
    const reply = Promise.withResolvers<void>();
    state.reply = reply.promise;
    await using screen = await render(<QueueWithPane />);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await screen.getByRole("button", { name: "Switch scope" }).click();
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).toBeVisible();
    expect(selectedRow()).toContain("#1 Older");
    reply.resolve();
    await expect.element(screen.getByText("1 answered", { exact: false })).toBeVisible();
    expect(selectedRow()).toContain("#1 Older");
  });

  it("moves on after answering a linked question, whichever arrives first", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Older"), run("b", "#2 Newer")],
      questions: [question("a", 1), question("b", 5)],
    };
    // The subscription drops the answered question before the answer's reply lands.
    state.onAnswer = () => {
      state.snapshot = {
        workflows: [],
        runs: [run("a", "#1 Older"), { ...run("b", "#2 Newer"), status: "running" }],
        questions: [question("a", 1)],
      };
    };
    await using screen = await render(<QueueWithPane deepLink="b" />);
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    expect(selectedRow()).toContain("#1 Older");
  });

  it("shows an invoked run's own question when a link names it", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [
        run("parent", "Release train"),
        { ...run("child", "Build step"), parentRunId: "parent" },
      ],
      questions: [question("child", 1)],
    };
    await using screen = await render(<QueueWithPane scope="all" deepLink="child" />);
    const detail = screen.getByRole("region", { name: "The picked run" });
    await expect.element(detail.getByRole("heading", { name: "Build step" })).toBeVisible();
    // The list still highlights the piece of work the run is part of.
    expect(selectedRow()).toContain("Release train");
  });

  it("keeps a run a link opened when the scope then changes", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Older"), run("b", "#2 Newer")],
      questions: [question("a", 1), question("b", 5)],
    };
    state.references = {};
    await using screen = await render(<QueueWithPane linkTo="b" />);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    await screen.getByRole("button", { name: "Follow link" }).click();
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    await screen.getByRole("button", { name: "Switch scope" }).click();
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    expect(selectedRow()).toContain("#2 Newer");
  });

  it("shows only the picked run in a pane too narrow for the list beside it", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [
        { ...run("ship", "Release 1.2"), status: "running" },
        { ...run("nightly", "Nightly sync"), status: "running" },
      ],
      questions: [],
    };
    const container = document.createElement("div");
    container.style.width = "460px";
    await using screen = await render(<QueueWithPane scope="all" deepLink="ship" />, {
      container,
    });

    await expect.element(screen.getByText("Run detail Release 1.2")).toBeVisible();
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).not.toBeInTheDocument();
  });

  it("shows the run a link names as itself, says so when there is none, and opens it when narrow", async () => {
    setup();
    state.snapshot = {
      workflows: [],
      runs: [
        run("parent", "Release train"),
        { ...run("child", "Build step"), parentRunId: "parent", status: "running" },
        run("other", "Unrelated run"),
      ],
      questions: [question("other", 1)],
    };
    state.references = {};
    {
      await using _ = await desktop();
      // A run another invoked shows as itself, not as the run that invoked it.
      await using screen = await render(<QueueWithPane scope="all" deepLink="child" />);
      await expect.element(screen.getByText("Run detail Build step")).toBeVisible();
      expect(screen.getByText("Run detail Unrelated run").query()).toBeNull();
    }
    {
      await using _ = await desktop();
      // A link to no run says so, and offers no other run's actions.
      await using screen = await render(<QueueWithPane scope="all" deepLink="gone" />);
      await expect.element(screen.getByText("This run is not here")).toBeVisible();
      expect(screen.getByRole("button", { name: /Bug/ }).query()).toBeNull();
    }
    const width = window.innerWidth;
    const height = window.innerHeight;
    await browserPage.viewport(420, 800);
    try {
      // Narrow, a link opens on the run, and Esc from its way back shows the list again.
      await using screen = await render(<QueueWithPane scope="all" deepLink="parent" />);
      await expect.element(screen.getByText("Run detail Release train")).toBeVisible();
      screen.getByRole("button", { name: "Back to the list" }).element().focus();
      await userEvent.keyboard("{Escape}");
      await expect.element(screen.getByRole("listbox", { name: "Runs" })).toHaveFocus();
    } finally {
      await browserPage.viewport(width, height);
    }
  });

  it("shows any item the run lists from a saved link, and says why it cannot otherwise", async () => {
    setup();
    await using _ = await desktop();
    const spec: WorkflowRunSubject = {
      kind: "url",
      key: "https://example.com/spec",
      address: "https://example.com/spec",
      title: "Release spec",
      url: "https://example.com/spec",
    };
    state.snapshot = { workflows: [], runs: [run("a", "#1 Crash")], questions: [] };
    state.references = { a: [touched(spec)] };
    {
      await using screen = await render(
        <QueueWithPane
          scope="all"
          deepLink="a"
          pane={{ pane: [{ kind: "url", key: spec.key }] }}
        />,
      );
      await expect
        .element(screen.getByRole("region", { name: "Linked item" }).getByText("Release spec"))
        .toBeVisible();
    }
    {
      await using screen = await render(
        <QueueWithPane scope="all" pane={{ pane: [{ kind: "url", key: spec.key }] }} />,
      );
      await expect
        .element(screen.getByText("This link does not say which run this is from."))
        .toBeVisible();
    }
    // Where nothing has run at all, the link still says why, rather than vanishing.
    state.snapshot = { workflows: [], runs: [], questions: [] };
    {
      await using screen = await render(
        <QueueWithPane scope="all" pane={{ pane: [{ kind: "url", key: spec.key }] }} />,
      );
      await expect
        .element(screen.getByText("This link does not say which run this is from."))
        .toBeVisible();
    }
  });
});

describe("WorkflowInbox unlisted runs", () => {
  it("keeps a linked run the list leaves out answerable after its row is picked", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash")],
      questions: [question("a", 1)],
    };
    state.unlisted = { old: { run: run("old", "#9 Old"), questions: [question("old", 0)] } };
    await using screen = await render(<QueueWithPane deepLink="old" />);
    await expect.element(screen.getByText("old: bug or intended?")).toBeVisible();
    // Picking its row lets go of the link; the run is still read on its own.
    await screen.getByRole("option", { name: /#9 Old/ }).click();
    await expect.element(screen.getByText("old: bug or intended?")).toBeVisible();
    expect(screen.getByText("Closed elsewhere").query()).toBeNull();
    await screen.getByRole("button", { name: /Bug/ }).click();
    await userEvent.keyboard("{Enter}");
    expect(state.commands).toContainEqual({ runId: "old", name: "triage", choice: "Bug" });
  });
});

describe("WorkflowInbox stale links", () => {
  const url = "https://example.com/spec";
  const itemPane = { pane: [{ kind: "url", key: url }] } satisfies WorkflowPaneState;

  it("says why a linked run could not be read, rather than that it is not here", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = { workflows: [], runs: [run("a", "#1 Crash")], questions: [] };
    state.lookupError = "The connection to Laptop was lost.";
    await using screen = await render(
      <QueueWithPane scope="all" deepLink="gone" pane={itemPane} />,
    );
    const viewer = screen.getByRole("region", { name: "Linked item" });
    await expect.element(viewer.getByText("The connection to Laptop was lost.")).toBeVisible();
    expect(screen.getByText("This run is not here").query()).toBeNull();
  });

  it("says a linked run is not here, even where nothing has run", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = { workflows: [], runs: [], questions: [] };
    state.references = {};
    await using screen = await render(<QueueWithPane scope="all" deepLink="gone" />);
    await expect.element(screen.getByText("This run is not here")).toBeVisible();
    expect(screen.getByText("No workflow runs yet").query()).toBeNull();
  });

  it("keeps the linked item's viewer, saying why, for a missing run and on a narrow screen", async () => {
    setup();
    state.snapshot = { workflows: [], runs: [run("a", "#1 Crash")], questions: [question("a", 1)] };
    state.references = {};
    {
      await using _ = await desktop();
      await using screen = await render(
        <QueueWithPane scope="all" deepLink="gone" pane={itemPane} />,
      );
      const viewer = screen.getByRole("region", { name: "Linked item" });
      await expect.element(viewer.getByText("This run is not here")).toBeVisible();
    }
    {
      // An agent's thread from a run that is not here does not open as if it belonged.
      await using _ = await desktop();
      await using screen = await render(
        <QueueWithPane scope="all" deepLink="gone" pane={{ pane: [{ thread: "t1" }] }} />,
      );
      const viewer = screen.getByRole("region", { name: "Linked item" });
      await expect.element(viewer.getByText("This run is not here")).toBeVisible();
    }
    const width = window.innerWidth;
    const height = window.innerHeight;
    await browserPage.viewport(420, 800);
    try {
      await using screen = await render(<QueueWithPane scope="all" pane={itemPane} />);
      await expect
        .element(screen.getByText("This link does not say which run this is from."))
        .toBeVisible();
    } finally {
      await browserPage.viewport(width, height);
    }
  });
});

describe("WorkflowInbox all runs", () => {
  it("lists every run in the same rows, decides a waiting one in place and shows the run of one that asks nothing", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [
        { ...run("a", "#101 Crash on start"), subject: issueSubject },
        {
          ...run("b", "Nightly report"),
          status: "completed",
          updatedAt: at(5),
          endedAt: at(5),
        },
      ],
      questions: [question("a", 1)],
    };
    state.references = { a: [touched(issueSubject)] };
    state.commands = [];
    state.fail = null;
    await using screen = await render(<QueueWithPane scope="all" />);

    // The waiting run is decided where it stands, with the same keys as under Needs you.
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).toHaveFocus();
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    // Each row says its age once.
    for (const row of document.querySelectorAll("[role=option]")) {
      const ages = row.querySelectorAll("[data-row-age]");
      expect(ages).toHaveLength(1);
      const age = ages[0]?.textContent ?? "";
      expect(age).not.toBe("");
      expect(row.textContent?.split(age).length).toBe(2);
    }
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Answered Bug.", { exact: false })).toBeVisible();
    // All runs stays on the run it answered, rather than moving on as Needs you does.
    expect(selectedRow()).toContain("#101 Crash on start");
    expect(state.commands).toEqual([{ runId: "a", name: "triage", choice: "Bug" }]);

    // A run that asks nothing shows its run as the detail, and L opens its linked item there too.
    await userEvent.keyboard("j");
    await expect.element(screen.getByText("Run detail Nightly report")).toBeVisible();
    expect(screen.getByRole("textbox", { name: /Reason for/ }).query()).toBeNull();
    await userEvent.keyboard("k");
    await userEvent.keyboard("l");
    await expect.element(screen.getByText("Issue view acme/widgets#101")).toBeVisible();
  });
});

describe("WorkflowInbox long lists", () => {
  it("keeps the list's keys after a row is clicked", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow"), run("c", "#3 Flaky")],
      questions: [question("a", 1), question("b", 2), question("c", 3)],
    };
    await using screen = await render(<QueueWithPane />);
    const questions = screen.getByRole("listbox", { name: "Questions" });
    await questions.getByRole("option").nth(1).click();
    await expect.element(questions).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(selectedRow()).toContain("#3 Flaky");
  });

  it("mounts only the rows in view and keeps the one J moves to in view", async () => {
    setup();
    await using _ = await desktop();
    const ids = Array.from({ length: 300 }, (_, index) => `r${index}`);
    state.snapshot = {
      workflows: [],
      runs: ids.map((id, index) => run(id, `Run ${index}`)),
      questions: ids.map((id, index) => question(id, index)),
    };
    await using screen = await render(<QueueWithPane />);
    const questions = screen.getByRole("listbox", { name: "Questions" });
    await expect.element(questions).toHaveFocus();
    await expect.element(screen.getByText("r0: bug or intended?")).toBeVisible();
    const options = () => questions.element().querySelectorAll("[role=option]");
    expect(options().length).toBeLessThan(100);
    expect(options()[0]).toHaveAttribute("aria-setsize", "300");

    await userEvent.keyboard("j".repeat(120));
    await expect.element(screen.getByText("r120: bug or intended?")).toBeVisible();
    const picked = document.getElementById(
      questions.element().getAttribute("aria-activedescendant")!,
    );
    expect(picked?.textContent).toContain("Run 120");
    expect(picked).toHaveAttribute("aria-posinset", "121");
    await expect.element(picked!).toBeInViewport();
    expect(options().length).toBeLessThan(100);

    // Scrolled far away, the picked row stays mounted, so the listbox still names it.
    const scroller = questions.element().querySelector<HTMLElement>("[tabindex='-1']")!;
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
    scroller.scrollTop = 0;
    await expect.element(screen.getByText("Run 0", { exact: true })).toBeVisible();
    const named = document.getElementById(
      questions.element().getAttribute("aria-activedescendant")!,
    );
    expect(named?.textContent).toContain("Run 120");
  });

  it("lays rows out at their own height when the interface font is larger", async () => {
    setup();
    await using _ = await desktop();
    const root = document.documentElement;
    const fontSize = root.style.fontSize;
    root.style.fontSize = "20px";
    try {
      const ids = Array.from({ length: 40 }, (_, index) => `r${index}`);
      state.snapshot = {
        workflows: [],
        runs: ids.map((id, index) => run(id, `Run ${index}`)),
        questions: ids.map((id, index) => question(id, index)),
      };
      await using screen = await render(<QueueWithPane />);
      await expect.element(screen.getByText("Run 0", { exact: true }).first()).toBeVisible();
      await expect
        .poll(() => {
          const rows = [
            ...screen
              .getByRole("listbox", { name: "Questions" })
              .element()
              .querySelectorAll("[role=option]"),
          ]
            .map((row) => row.getBoundingClientRect())
            .sort((a, b) => a.top - b.top);
          return (
            rows.slice(1).every((row, index) => row.top >= rows[index]!.bottom - 0.5) &&
            rows[0]!.height === 40
          );
        })
        .toBe(true);
    } finally {
      root.style.fontSize = fontSize;
    }
  });
});

describe("WorkflowInbox numbers off the list", () => {
  it("arms a choice from a focused button and hands Enter to the list", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [question("a", 1), question("b", 2)],
    };
    await using screen = await render(<QueueWithPane />);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();

    // As after closing a run opened with a click: focus is back on Open run.
    screen
      .getByRole("button", { name: /Open run/ })
      .element()
      .focus();
    await expect
      .element(screen.getByText("Pick with a number, then confirm with Enter", { exact: false }))
      .toBeVisible();
    await userEvent.keyboard("1");
    await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();
    await expect.element(screen.getByRole("listbox", { name: "Questions" })).toHaveFocus();
    expect(state.commands).toEqual([]);

    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    expect(state.commands).toEqual([{ runId: "a", name: "triage", choice: "Bug" }]);
  });

  it("sends the armed choice, not a focused one, where the list is hidden", async () => {
    setup();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash")],
      questions: [question("a", 1)],
    };
    const width = window.innerWidth;
    const height = window.innerHeight;
    await browserPage.viewport(420, 800);
    try {
      await using screen = await render(<QueueWithPane deepLink="a" />);
      const intended = screen.getByRole("button", { name: /Intended/ });
      await expect.element(intended).toBeVisible();
      intended.element().focus();
      await userEvent.keyboard("1");
      await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();
      await userEvent.keyboard("{Enter}");
      await expect
        .poll(() => state.commands)
        .toEqual([{ runId: "a", name: "triage", choice: "Bug" }]);
    } finally {
      await browserPage.viewport(width, height);
    }
  });
});
