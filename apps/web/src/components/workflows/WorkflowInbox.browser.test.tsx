import { AsyncResult, Atom } from "effect/reactivity";
import * as Cause from "effect/Cause";
import {
  EnvironmentId,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunReference,
  type WorkflowRunSubject,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render as baseRender } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarProvider } from "../ui/sidebar";

const render: typeof baseRender = (ui, options) =>
  baseRender(
    <SharedTooltipProvider>
      <SidebarProvider>{ui}</SidebarProvider>
    </SharedTooltipProvider>,
    options,
  );
import { useRightPanelStore } from "../../rightPanelStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { WorkflowInbox } from "./WorkflowInbox";
import type { WorkflowPaneState } from "./workflowPane.logic";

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
  // Where each answer went.
  answeredOn: [] as Array<string>,
  // Several environments' lists, in place of the one `snapshot` stands for.
  sources: null as ReadonlyArray<{
    environmentId: string;
    snapshot: unknown;
    error: string | null;
  }> | null,
  fail: null as string | null,
  references: {} as Record<string, ReadonlyArray<unknown>>,
  steps: {} as Record<string, ReadonlyArray<unknown>>,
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
      resumeWorkflowRun: {
        ...actual.serverEnvironment.resumeWorkflowRun,
        permissionAtom: () => canOperate,
      },
      cancelWorkflowRun: {
        ...actual.serverEnvironment.cancelWorkflowRun,
        permissionAtom: () => canOperate,
      },
    },
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
// Every environment's live list is the one the test sets.
vi.mock(import("./useWorkflowEnvironmentIds"), async (original) => ({
  ...(await original()),
  useWorkflowSnapshots: (() =>
    state.sources ?? [{ environmentId, snapshot: state.snapshot, error: null }]) as never,
}));
// Ages and retry countdowns count from a fixed minute: an hour after the runs' `at(0)`.
vi.mock(import("../../hooks/useNowMinute"), () => ({ useNowMinute: () => "2026-11-01T01:00" }));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  // The live list, and a run's steps and references; anything else, such as a tab's own item, is
  // still loading.
  useEnvironmentQuery: ((request: unknown) => ({
    data:
      request === state.live
        ? state.snapshot
        : typeof (request as { runId?: unknown } | null)?.runId === "string"
          ? {
              run: null,
              steps: state.steps[(request as { runId: string }).runId] ?? [],
              references: state.references[(request as { runId: string }).runId] ?? [],
            }
          : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => (value: { readonly environmentId: string; readonly input: unknown }) => {
    state.commands.push(value.input);
    state.answeredOn.push(value.environmentId);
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
  useEnvironments: (() => ({
    environments: [
      { environmentId, label: "Laptop" },
      { environmentId: "server", label: "Server" },
    ],
  })) as never,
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
const activeTab = () => document.querySelector("[data-active-tab=true]")?.textContent;
const tabTitles = () =>
  [...document.querySelectorAll("[data-active-tab]")].map((tab) => tab.textContent);

/** Fresh mock state for each test, before it sets its own. */
function setup() {
  localStorage.removeItem("t3code:workflows:collapsed-sections");
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  state.commands = [];
  state.answeredOn = [];
  state.sources = null;
  state.fail = null;
  state.references = {};
  state.steps = {};
  state.onAnswer = null;
  state.reply = null;
}

describe("WorkflowInbox", () => {
  it("keeps failed approvals selected, advances on success and skips paused runs", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [
        run("a", "#1 Crash"),
        run("b", "#2 Slow"),
        { ...run("c", "#3 Paused"), status: "paused" },
      ],
      questions: [
        question("a", 1),
        {
          ...question("b", 2),
          request: {
            title: "b: bug or intended?",
            choices: ["Bug", "Intended"],
            choiceDetails: [{ value: "Intended", requireReason: true }],
          },
        },
      ],
    };
    state.commands = [];
    state.fail = "This question is no longer open";
    await using screen = await render(<QueueWithPane scope="all" />);
    const section = screen.getByRole("group", { name: "Needs approval" });
    await expect.element(section.getByRole("button")).toHaveAttribute("aria-expanded", "true");
    const header = screen.getByRole("navigation", { name: "Workflows breadcrumb" });
    await expect.element(header.getByText("#1 Crash")).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();
    expect(section.element().querySelectorAll("[role=option]")).toHaveLength(2);
    const reason = screen.getByRole("textbox", { name: /Reason for/ });
    await reason.fill("Seen in build 12");
    await screen.getByRole("button", { name: "Next question" }).click();
    await expect
      .element(screen.getByRole("heading", { name: "b: bug or intended?" }))
      .toBeVisible();
    await expect.element(reason).toHaveValue("");
    await userEvent.keyboard("k");
    await expect.element(reason).toHaveValue("Seen in build 12");

    // A number arms the choice; nothing is sent until Enter.
    await userEvent.keyboard("1");
    expect(state.commands).toEqual([]);
    await expect
      .element(screen.getByRole("button", { name: /Bug 1/ }))
      .toHaveAttribute("aria-pressed", "true");

    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByText("This question is no longer open", { exact: false }))
      .toBeVisible();
    expect(selectedRow()).toContain("#1 Crash");

    state.fail = null;
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("heading", { name: "b: bug or intended?" }))
      .toBeVisible();
    await expect.element(header.getByText("#2 Slow")).toBeVisible();
    await expect.element(screen.getByText("View run")).toBeVisible();

    await screen.getByRole("button", { name: /Intended/ }).click();
    await expect.element(reason).toHaveFocus();
    await expect
      .element(screen.getByRole("button", { name: "Intended", exact: true }))
      .toBeDisabled();
    await userEvent.keyboard("See spec{Shift>}{Enter}{/Shift}Section 2");
    expect(state.commands).toHaveLength(2);
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).toHaveFocus();
    await expect.element(header.getByText("#2 Slow")).toBeVisible();
    expect(state.commands).toEqual([
      { runId: "a", name: "triage", choice: "Bug", reason: "Seen in build 12" },
      { runId: "a", name: "triage", choice: "Bug", reason: "Seen in build 12" },
      { runId: "b", name: "triage", choice: "Intended", reason: "See spec\nSection 2" },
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
  readonly scope?: "needs-you" | "approvals" | "all";
  readonly pane?: WorkflowPaneState;
}) {
  const [pane, setPane] = useState<WorkflowPaneState>(initialPane);
  const [runId, setRunId] = useState<string | null>(deepLink);
  const [scope, setScope] = useState(initialScope);
  return (
    <div className="flex h-[700px] w-full flex-col">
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
      <output aria-label="Address run">{runId}</output>
      <WorkflowInbox
        environmentIds={[environmentId]}
        scope={scope}
        selectedRun={runId === null ? null : { environmentId, runId }}
        onOpenRun={vi.fn()}
        pane={pane}
        onPaneChange={(target, next) => {
          setRunId(target.runId);
          setPane(next);
        }}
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
    const agentStep = (name: string, minute: number) => ({
      name,
      kind: "agent",
      status: "completed",
      attempts: 1,
      detail: null,
      threadId: `thread-${name}`,
      environmentId: null,
      result: null,
      said: null,
      startedAt: at(minute),
      endedAt: at(minute + 1),
    });
    state.steps = {
      a: [
        { ...agentStep("reproduce", 0), said: "Reproduced on startup." },
        { ...agentStep("fix", 1), result: "Fixed after the question was asked." },
      ],
    };
    state.commands = [];
    state.fail = null;
    await using screen = await render(<QueueWithPane />);
    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();

    const focus = screen.getByRole("region", { name: "Run focus" });
    await expect.element(focus.getByText("Reproduced on startup.")).toBeVisible();
    expect(focus.getByText("Fixed after the question was asked.").query()).toBeNull();

    // A link the app has no view for opens on the web, and says so.
    const spec = screen.getByRole("link", { name: "Spec" });
    await expect.element(spec).toHaveAttribute("target", "_blank");
    await expect.element(spec).toHaveAttribute("href", "https://example.com/spec");

    // The list takes focus as the queue opens, so its keys work at once.
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).toHaveFocus();

    // Typing in a field never reaches the queue: a 1 in the filter arms no choice.
    await screen.getByRole("searchbox", { name: "Search runs" }).fill("crash 1");
    expect(screen.getByRole("button", { name: /Cancel/ }).query()).toBeNull();
    await screen.getByRole("searchbox", { name: "Search runs" }).fill("crash");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).toHaveFocus();
    await screen.getByRole("textbox", { name: /Reason for/ }).fill("half-written reason");
    await userEvent.keyboard("{Escape}");

    const detail = screen.getByRole("region", { name: "The picked question" });
    const before = detail.element().getBoundingClientRect();
    await userEvent.keyboard("l");
    // A sibling tab beside the run's own, in the same canvas: the two panes keep their size.
    await expect
      .element(
        detail
          .getByRole("region", { name: "Linked item" })
          .getByText("Issue view acme/widgets#101"),
      )
      .toBeVisible();
    const after = detail.element().getBoundingClientRect();
    expect([after.x, after.width]).toEqual([before.x, before.width]);
    expect(tabTitles()).toEqual(["#101 Crash on start", "#101"]);
    expect(activeTab()).toBe("#101");
    // The question stays in sight under the tab, with the way back to it.
    await expect.element(screen.getByRole("button", { name: /back to run/ })).toBeVisible();
    // Opened from the keyboard, the item takes focus to be read and tabbed through.
    await expect.element(detail.getByRole("region", { name: "Linked item" })).toHaveFocus();

    // Keys typed in the tab are its own: a number there arms nothing, Enter sends nothing.
    // Tab goes on into the item's own controls, not back to the list.
    await userEvent.tab();
    await expect.element(screen.getByRole("button", { name: "Close issue" })).toHaveFocus();
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: /Cancel/ }).query()).toBeNull();

    // Esc goes back to the run; the tab stays open beside it.
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByText("Issue view acme/widgets#101")).not.toBeInTheDocument();
    expect(activeTab()).toBe("#101 Crash on start");
    expect(tabTitles()).toHaveLength(2);
    expect(selectedRow()).toContain("#101 Crash on start");
    // Focus left in the closed tab comes back to the list, where the queue's keys work.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Runs");
    await expect
      .element(screen.getByRole("searchbox", { name: "Search runs" }))
      .toHaveValue("crash");
    await expect
      .element(screen.getByRole("textbox", { name: /Reason for/ }))
      .toHaveValue("half-written reason");

    // Moving on closes the last run's sibling tabs and returns to the clean breadcrumb header.
    await userEvent.keyboard("j");
    await expect
      .element(screen.getByRole("heading", { name: "b: bug or intended?" }))
      .toBeVisible();
    expect(tabTitles()).toEqual([]);
    await userEvent.keyboard("l");
    await expect.element(screen.getByText("Pull request view acme/widgets#7")).toBeVisible();
    expect(tabTitles()).toEqual(["PR #7 Fix the crash", "#7"]);
    await userEvent.keyboard("k");
    expect(tabTitles()).toEqual([]);
    await expect
      .element(screen.getByRole("textbox", { name: /Reason for/ }))
      .toHaveValue("half-written reason");
    // The address keeps naming the shown run once no tab is left to close, so reload reopens it.
    await userEvent.keyboard("j");
    await expect
      .element(screen.getByRole("status", { name: "Address run" }))
      .toHaveTextContent("b");
    await userEvent.keyboard("k");
    await expect
      .element(screen.getByRole("status", { name: "Address run" }))
      .toHaveTextContent("a");

    // Opened from the run's own link, the return bar's way back gives the link focus again.
    const link = screen.getByRole("button", { name: "#101", exact: true }).element();
    await userEvent.click(link);
    await expect.element(screen.getByText("Issue view acme/widgets#101")).toBeVisible();
    await screen.getByRole("button", { name: /back to run/ }).click();
    await expect.element(screen.getByText("Issue view acme/widgets#101")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(link);

    // Each agent step offers its thread on its own line, folded or not; it opens as a sibling tab.
    const reproduce = screen.getByRole("button", { name: /^reproduce/ });
    await expect.element(reproduce).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "Open thread" }).elements()).toHaveLength(2);
    await screen.getByRole("button", { name: "Open thread" }).first().click();
    await expect.poll(tabTitles).toEqual(["#101 Crash on start", "#101", "Thread"]);
    expect(activeTab()).toBe("Thread");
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
    await expect
      .element(screen.getByRole("heading", { name: "b: bug or intended?" }))
      .toBeVisible();

    // A plain click in the question puts focus on its scroll area; J still moves.
    await screen.getByRole("heading", { name: "b: bug or intended?" }).click();
    expect(document.activeElement?.closest('[aria-label="The picked question"]')).not.toBeNull();
    await userEvent.keyboard("k");
    expect(selectedRow()).toContain("#101 Crash on start");

    // On a button, J moves too, but a number stays the button's: nothing is answered.
    screen.getByRole("button", { name: "Stop" }).element().focus();
    await userEvent.keyboard("1");
    expect(screen.getByRole("button", { name: /Cancel/ }).query()).toBeNull();
    await userEvent.keyboard("j");
    expect(selectedRow()).toContain("PR #7 Fix the crash");

    // An open filter menu keeps its letters for type-ahead; Esc closes it, then goes back.
    await screen.getByRole("button", { name: "Filter runs" }).click();
    await expect.element(browserPage.getByRole("menu")).toBeVisible();
    await userEvent.keyboard("j");
    expect(selectedRow()).toContain("PR #7 Fix the crash");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("button", { name: "Filter runs" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).toHaveFocus();

    // In a sibling tab, J from one of its buttons moves on to the next run, back in the list.
    await userEvent.keyboard("k");
    await userEvent.keyboard("l");
    await screen.getByRole("button", { name: "Close issue" }).click();
    await userEvent.keyboard("j");
    expect(selectedRow()).toContain("PR #7 Fix the crash");
    await expect.element(screen.getByText("Issue view acme/widgets#101")).not.toBeInTheDocument();
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).toHaveFocus();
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
    const listbox = screen.getByRole("listbox", { name: "Runs" }).element();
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

  it("moves to the next approval when the completed run moves to Settled before the reply", async () => {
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
    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();
    await userEvent.keyboard("j");
    expect(selectedRow()).toContain("#2 Newer");
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();
    await screen.getByRole("group", { name: "Settled" }).getByRole("button").click();
    expect(selectedRow()).toContain("#1 Older");
    await expect
      .element(screen.getByRole("group", { name: "Settled" }).getByText("#2 Newer"))
      .toBeVisible();
    state.onAnswer = null;
  });

  it("respects a different selection made before the answer returns", async () => {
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
    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await screen.getByRole("button", { name: "Switch scope" }).click();
    await expect.element(screen.getByRole("listbox", { name: "Runs" })).toBeVisible();
    expect(selectedRow()).toContain("#1 Older");
    await screen.getByRole("option", { name: /#2 Newer/ }).click();
    reply.resolve();
    await expect.element(screen.getByText("View run")).toBeVisible();
    expect(selectedRow()).toContain("#2 Newer");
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
    await expect
      .element(screen.getByRole("heading", { name: "b: bug or intended?" }))
      .toBeVisible();
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();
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
    const detail = screen.getByRole("region", { name: "The picked question" });
    await expect
      .element(detail.getByRole("heading", { name: "child: bug or intended?" }))
      .toBeVisible();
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
    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Follow link" }).click();
    await expect
      .element(screen.getByRole("heading", { name: "b: bug or intended?" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Switch scope" }).click();
    await expect
      .element(screen.getByRole("heading", { name: "b: bug or intended?" }))
      .toBeVisible();
    expect(selectedRow()).toContain("#2 Newer");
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
      await expect.element(screen.getByRole("heading", { name: "Build step" })).toBeVisible();
      expect(screen.getByRole("heading", { name: "Unrelated run" }).query()).toBeNull();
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
      await expect.element(screen.getByRole("heading", { name: "Release train" })).toBeVisible();
      // The reading column fits the narrow screen without scrolling sideways.
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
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
      expect(activeTab()).toBe("Release spec");
    }
    // A tab names its item by its key until the run's references say more.
    state.references = {};
    {
      await using screen = await render(
        <QueueWithPane
          scope="all"
          deepLink="a"
          pane={{ pane: [{ kind: "url", key: spec.key }] }}
        />,
      );
      await expect.element(screen.getByText("This run no longer lists it.")).toBeVisible();
      expect(activeTab()).toBe(spec.key);
    }
  });
});

describe("WorkflowInbox stale links", () => {
  const url = "https://example.com/spec";
  const itemPane = { pane: [{ kind: "url", key: url }] } satisfies WorkflowPaneState;

  it("says a linked run is not here, even where nothing has run", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = { workflows: [], runs: [], questions: [] };
    state.references = {};
    await using screen = await render(<QueueWithPane scope="all" deepLink="gone" />);
    await expect.element(screen.getByText("This run is not here")).toBeVisible();
    expect(screen.getByText("No workflow runs yet").query()).toBeNull();
  });

  it("opens no tab for a run that is not here", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = { workflows: [], runs: [run("a", "#1 Crash")], questions: [question("a", 1)] };
    state.references = {};
    await using screen = await render(
      <QueueWithPane scope="all" deepLink="gone" pane={itemPane} />,
    );
    await expect.element(screen.getByText("This run is not here")).toBeVisible();
    expect(screen.getByRole("region", { name: "Linked item" }).query()).toBeNull();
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
    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect.element(screen.getByText("Answered Bug.", { exact: false })).toBeVisible();
    // The final decision stays on its run.
    expect(selectedRow()).toContain("#101 Crash on start");
    expect(state.commands).toEqual([{ runId: "a", name: "triage", choice: "Bug" }]);

    // Expand Finished so j steps into the completed run; it has no action bar, and L opens links.
    await screen.getByRole("group", { name: "Settled" }).getByRole("button").click();
    screen.getByRole("listbox", { name: "Runs" }).element().focus();
    await userEvent.keyboard("j");
    await expect.element(screen.getByRole("heading", { name: "Nightly report" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: /Reason for/ }).query()).toBeNull();
    expect(screen.getByRole("button", { name: /Resume/ }).query()).toBeNull();
    await userEvent.keyboard("k");
    await userEvent.keyboard("l");
    await expect.element(screen.getByText("Issue view acme/widgets#101")).toBeVisible();
  });
});

describe("WorkflowInbox across environments", () => {
  it("lists every environment's runs as one, says where each is and which files are broken, and answers on the run's own", async () => {
    setup();
    await using _ = await desktop();
    const server = EnvironmentId.make("server");
    state.sources = [
      {
        environmentId,
        snapshot: { workflows: [], runs: [run("a", "#1 Crash")], questions: [question("a", 1)] },
        error: null,
      },
      {
        environmentId: server,
        snapshot: {
          workflows: [],
          // The same run id on another server is another run.
          runs: [run("a", "#2 Slow")],
          questions: [question("a", 2)],
          definition: { revision: 2, problem: "release.ts: unexpected token" },
        },
        error: null,
      },
    ];
    const onOpenDefinitions = vi.fn();
    await using screen = await render(
      <div className="flex h-[700px] w-full">
        <WorkflowInbox
          environmentIds={[environmentId, server]}
          scope="needs-you"
          selectedRun={null}
          onOpenRun={vi.fn()}
          pane={{}}
          onPaneChange={vi.fn()}
          onOpenDefinitions={onOpenDefinitions}
        />
      </div>,
    );

    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();
    const listed = () => document.querySelectorAll('[aria-label="Runs"] [role=option]');
    const rows = [...listed()].map((row) => row.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("#1 Crash");
    expect(rows[0]).toContain("Laptop");
    expect(rows[1]).toContain("#2 Slow");
    expect(rows[1]).toContain("Server");

    await expect
      .element(screen.getByText("A workflow file on Server has a problem."))
      .toBeVisible();
    expect(document.querySelectorAll("[role=alert]")).toHaveLength(1);
    await screen.getByRole("button", { name: "Open the file" }).click();
    expect(onOpenDefinitions).toHaveBeenCalledWith(server);

    // The Environment filter narrows the list to one server.
    await screen.getByRole("button", { name: "Filter runs" }).click();
    await browserPage.getByRole("menuitem", { name: /^Environment/ }).click();
    await browserPage.getByRole("menuitemradio", { name: "Server", exact: true }).click();
    await expect.poll(() => listed().length).toBe(1);
    expect(selectedRow()).toContain("#2 Slow");

    screen.getByRole("listbox", { name: "Runs" }).element().focus();
    await userEvent.keyboard("1");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => state.answeredOn).toEqual([server]);
    expect(state.commands).toEqual([{ runId: "a", name: "triage", choice: "Bug" }]);
  });
});

describe("WorkflowInbox paused runs and slow environments", () => {
  const props = {
    selectedRun: null,
    onOpenRun: vi.fn(),
    pane: {},
    onPaneChange: vi.fn(),
    onOpenDefinitions: vi.fn(),
  };

  it("lists a run paused for you under Needs you, shows its run when picked, and files it under Paused", async () => {
    setup();
    await using _ = await desktop();
    state.sources = null;
    state.snapshot = {
      workflows: [],
      runs: [
        run("a", "#1 Crash"),
        { ...run("held", "#2 Nightly sweep"), status: "paused", updatedAt: at(5) },
        // One that tries again by itself does not wait on you.
        { ...run("retrying", "#3 Flaky"), status: "paused", resumesAt: at(30) },
      ],
      questions: [question("a", 1)],
    };
    // The app's registry, so a permission can change while the run shows.
    await using screen = await render(
      <AppAtomRegistryProvider>
        <div className="flex h-[700px] w-full">
          <WorkflowInbox {...props} environmentIds={[environmentId]} scope="needs-you" />
        </div>
      </AppAtomRegistryProvider>,
    );

    const listed = () =>
      [...document.querySelectorAll('[aria-label="Runs"] [role=option]')].map(
        (row) => row.textContent ?? "",
      );
    await expect.poll(() => listed().length).toBe(2);
    expect(listed()[1]).toContain("#2 Nightly sweep");
    expect(listed().join(" ")).not.toContain("#3 Flaky");

    screen.getByRole("listbox", { name: "Runs" }).element().focus();
    await userEvent.keyboard("j");
    expect(selectedRow()).toContain("#2 Nightly sweep");
    await expect
      .element(screen.getByRole("heading", { name: "Paused until you resume it" }))
      .toBeVisible();

    await screen.getByRole("button", { name: "Filter runs" }).click();
    await browserPage.getByRole("menuitem", { name: /^Kind/ }).click();
    await browserPage.getByRole("menuitemradio", { name: /^Paused/ }).click();
    await expect.poll(() => listed()).toHaveLength(1);
    expect(listed()[0]).toContain("#2 Nightly sweep");
    await screen.getByRole("button", { name: "Filter runs" }).click();
    await browserPage.getByRole("menuitem", { name: /^Kind/ }).click();
    await browserPage.getByRole("menuitemradio", { name: /^All kinds/ }).click();
    await expect.poll(() => listed()).toHaveLength(2);

    // Read-only, Resume and Stop are there to see but not to press, and Enter resumes nothing.
    screen.getByRole("listbox", { name: "Runs" }).element().focus();
    appAtomRegistry.set(canOperate, false);
    await expect.element(screen.getByRole("button", { name: /Resume/ })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: /Stop/ })).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    expect(state.commands).toEqual([]);
    appAtomRegistry.set(canOperate, true);

    // Enter resumes it, and Needs you moves on to what still waits.
    state.onAnswer = () => {
      state.snapshot = {
        ...state.snapshot,
        runs: [run("a", "#1 Crash"), { ...run("held", "#2 Nightly sweep"), status: "running" }],
      };
    };
    await expect.element(screen.getByRole("button", { name: /Resume/ })).toBeEnabled();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => state.commands).toEqual([{ runId: "held" }]);
    await expect.poll(selectedRow).toContain("#1 Crash");
  });

  it("highlights a paused run the address names under Needs you and moves from it", async () => {
    setup();
    await using _ = await desktop();
    state.sources = null;
    state.snapshot = {
      workflows: [],
      runs: [
        run("a", "#1 Crash"),
        { ...run("held", "#2 Nightly sweep"), status: "paused", updatedAt: at(5) },
      ],
      questions: [question("a", 1)],
    };
    await using screen = await render(
      <div className="flex h-[700px]">
        <WorkflowInbox
          {...props}
          environmentIds={[environmentId]}
          scope="needs-you"
          selectedRun={{ environmentId, runId: "held" }}
        />
      </div>,
    );

    await expect.poll(selectedRow).toContain("#2 Nightly sweep");
    screen.getByRole("listbox", { name: "Runs" }).element().focus();
    await userEvent.keyboard("k");
    expect(selectedRow()).toContain("#1 Crash");
  });

  it("shows an environment's runs while another is still loading, and says which one is", async () => {
    setup();
    await using _ = await desktop();
    const server = EnvironmentId.make("server");
    state.sources = [
      {
        environmentId,
        snapshot: { workflows: [], runs: [run("a", "#1 Crash")], questions: [question("a", 1)] },
        error: null,
      },
      { environmentId: server, snapshot: null, error: null },
    ];
    await using screen = await render(
      <div className="flex h-[700px]">
        <WorkflowInbox {...props} environmentIds={[environmentId, server]} scope="needs-you" />
      </div>,
    );

    await expect
      .element(screen.getByRole("heading", { name: "a: bug or intended?" }))
      .toBeVisible();
    await expect.element(screen.getByText("Loading the runs on Server…")).toBeVisible();
    expect(screen.getByRole("status", { name: "Loading workflow runs" }).query()).toBeNull();
  });
});

describe("WorkflowInbox priority list", () => {
  const props = {
    environmentIds: [environmentId] as const,
    selectedRun: null,
    onOpenRun: vi.fn(),
    pane: {},
    onPaneChange: vi.fn(),
    onOpenDefinitions: vi.fn(),
  };
  const runs: ReadonlyArray<WorkflowRun> = [
    { ...run("asks", "Approve release"), workflow: "release", subject: pullRequestSubject },
    {
      ...run("held", "Fix flaky test"),
      workflow: "factory",
      status: "paused",
      startedAt: at(3),
      updatedAt: at(5),
    },
    {
      ...run("busy", "Sync translations"),
      workflow: "translate",
      status: "running",
      startedAt: at(58),
      updatedAt: at(59),
      progress: {
        done: 2,
        failed: 0,
        step: { name: "translate", kind: "agent", status: "running", startedAt: at(59) },
      },
    },
    {
      ...run("retrying", "Rebase stale PRs"),
      workflow: "modernize",
      status: "paused",
      resumesAt: at(63),
      startedAt: at(38),
      updatedAt: at(57),
    },
    {
      ...run("done", "Audit dependencies"),
      workflow: "audit",
      status: "completed",
      tags: ["nightly"],
      updatedAt: at(9),
      endedAt: at(9),
    },
  ];
  const options = () =>
    [...document.querySelectorAll('[aria-label="Runs"] [role=option]')] as HTMLElement[];
  const titles = () => options().map((row) => row.querySelector("[data-row-title]")?.textContent);
  async function pickFilter(subMenu: RegExp, option: string) {
    await browserPage.getByRole("button", { name: "Filter runs" }).click();
    await browserPage.getByRole("menuitem", { name: subMenu }).click();
    await browserPage.getByRole("menuitemradio", { name: option, exact: true }).click();
    await expect.poll(() => document.querySelector("[role=menu]")).toBeNull();
  }

  it("starts Settled folded, steps J/K over folded tiers, and wires filter menu and / search", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = { workflows: [], runs, questions: [question("asks", 1)] };
    await using screen = await render(
      <div className="flex h-[800px] w-full">
        <WorkflowInbox {...props} environmentIds={[environmentId]} scope="all" />
      </div>,
    );

    // A paused run is still in progress, but has no decision to make.
    await expect
      .poll(titles)
      .toEqual(["Approve release", "Sync translations", "Rebase stale PRs", "Fix flaky test"]);
    await screen.getByRole("group", { name: "Settled" }).getByRole("button").click();
    await expect.poll(() => options().length).toBe(5);

    const running = screen.getByRole("group", { name: "Working" }).getByRole("button");
    await running.click();
    await expect.element(running).toHaveAttribute("aria-expanded", "false");
    expect(titles()).toEqual(["Approve release", "Audit dependencies"]);
    screen.getByRole("listbox", { name: "Runs" }).element().focus();
    await userEvent.keyboard("j");
    await userEvent.keyboard("j");
    expect(selectedRow()).toContain("Audit dependencies");
    await running.click();
    const approvals = screen.getByRole("group", { name: "Needs approval" }).getByRole("button");
    await approvals.click();
    expect(titles()).not.toContain("Approve release");
    screen.getByRole("listbox", { name: "Runs" }).element().focus();
    await userEvent.keyboard("a");
    expect(selectedRow()).toContain("Approve release");
    await pickFilter(/^Status/, "Needs approval");
    await expect.poll(titles).toEqual(["Approve release"]);
    await screen.getByRole("button", { name: "Show all", exact: true }).click();

    await pickFilter(/^Tag/, "#nightly");
    await expect.poll(titles).toEqual(["Audit dependencies"]);
    await pickFilter(/^Tag/, "All tags");

    screen.getByRole("listbox", { name: "Runs" }).element().focus();
    await userEvent.keyboard("/");
    await expect.element(screen.getByRole("searchbox", { name: "Search runs" })).toHaveFocus();
    await userEvent.keyboard("rebase");
    await expect.poll(titles).toEqual(["Rebase stale PRs"]);
  });

  it("keeps the active workflow filter when answering its last question clears the queue", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = { workflows: [], runs, questions: [question("asks", 1)] };
    await using screen = await render(
      <div className="flex h-[800px] w-full">
        <WorkflowInbox {...props} environmentIds={[environmentId]} scope="needs-you" />
      </div>,
    );
    const queued = () =>
      [...document.querySelectorAll('[aria-label="Runs"] [data-row-title]')].map(
        (title) => title.textContent,
      );
    await expect.poll(queued).toEqual(["Approve release", "Fix flaky test"]);

    await pickFilter(/^Workflow/, "release");
    await expect.poll(queued).toEqual(["Approve release"]);
    state.onAnswer = () => {
      state.snapshot = { workflows: [], runs, questions: [] };
    };
    await screen.getByRole("button", { name: /Intended/ }).click();
    await expect.element(screen.getByText("Queue clear.")).toBeVisible();
    expect(queued()).toEqual([]);
    await expect.element(screen.getByRole("button", { name: "release" })).toBeVisible();
  });
});
