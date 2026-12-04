import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import {
  EnvironmentId,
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
  commands: [] as Array<unknown>,
  fail: null as string | null,
  references: {} as Record<string, ReadonlyArray<unknown>>,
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
  useEnvironmentQuery: ((request: unknown) =>
    request === null
      ? { data: null, error: null, isPending: false, refresh: vi.fn() }
      : {
          data:
            request === state.live
              ? state.snapshot
              : {
                  run: null,
                  steps: [],
                  references: state.references[(request as { runId?: string }).runId ?? ""] ?? [],
                },
          error: null,
          isPending: false,
          refresh: vi.fn(),
        }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (value: { readonly input: unknown }) => {
    state.commands.push(value.input);
    return Promise.resolve(
      state.fail === null
        ? AsyncResult.success(undefined)
        : AsyncResult.failure(Cause.fail({ problem: state.fail })),
    );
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

describe("WorkflowInbox", () => {
  it("answers only on confirm, stays put on failure, advances on success, and ends clear", async () => {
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
  scope = "needs-you",
}: {
  readonly deepLink?: string | null;
  readonly scope?: "needs-you" | "all";
}) {
  const [pane, setPane] = useState<WorkflowPaneState>({});
  const [runId, setRunId] = useState<string | null>(deepLink);
  const [runOpen, setRunOpen] = useState(false);
  return (
    <div className="flex h-[700px]">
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

    // On a button, J moves too, but a number and Enter stay the button's: nothing is answered.
    const openRun = screen.getByRole("button", { name: /Open run/ });
    openRun.element().focus();
    await userEvent.keyboard("1");
    expect(screen.getByText("Answer Bug? Press", { exact: false }).query()).toBeNull();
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
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [
        { ...run("a", "#101 Crash on start"), subject: issueSubject },
        { ...run("b", "PR #7 Fix the crash"), subject: pullRequestSubject },
      ],
      questions: [question("a", 1), question("b", 2)],
    };
    state.references = { a: [touched(issueSubject)], b: [touched(pullRequestSubject)] };
    state.commands = [];
    state.fail = null;
    await using screen = await render(<QueueWithPane />);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    await screen.getByRole("textbox", { name: /Reason for/ }).fill("draft kept");
    await userEvent.keyboard("{Escape}");
    const detail = screen.getByRole("region", { name: "The picked question" });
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
    await expect.element(screen.getByRole("button", { name: /Follow|Bug/ }).first()).toBeVisible();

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

describe("WorkflowInbox all runs", () => {
  it("lists every run in the same rows, decides a waiting one in place and shows the run of one that asks nothing", async () => {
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
      expect(row.textContent?.match(/ago/g)?.length ?? 0).toBeLessThanOrEqual(1);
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
