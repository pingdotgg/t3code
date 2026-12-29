import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Cause from "effect/Cause";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WorkflowRequestError,
  type WorkflowQuestion,
  type WorkflowRun,
} from "@t3tools/contracts/workflow";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { WorkflowInbox } from "./WorkflowInbox";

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
  useEnvironmentLabel: ((id: EnvironmentId | null) =>
    id === environmentId ? "Laptop" : null) as never,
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

    // Enter leaves the filter. Holding it must not answer the armed question.
    await userEvent.keyboard("/{Enter>2/}");
    expect(state.commands).toEqual([]);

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

  it("moves with J on a non-Latin layout unless a shortcut is configured on the key", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash"), run("b", "#2 Slow")],
      questions: [question("a", 1), question("b", 2)],
    };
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
    const press = (key: string, code: string) => {
      const event = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true });
      (document.activeElement ?? document.body).dispatchEvent(event);
      return event.defaultPrevented;
    };

    // The J and K keys on a Russian layout.
    expect(press("о", "KeyJ")).toBe(true);
    await expect.element(screen.getByText("b: bug or intended?")).toBeVisible();
    expect(press("л", "KeyK")).toBe(true);
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    // Caps Lock types another character, which is not the list's key.
    expect(press("О", "KeyJ")).toBe(false);

    const keybindings = compileResolvedKeybindingsConfig([{ key: "j", command: "thread.jump.1" }]);
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    using _keybindings = vi
      .spyOn(appAtomRegistry, "get")
      .mockImplementation(((atom: Parameters<typeof get>[0]) =>
        atom === primaryServerKeybindingsAtom ? keybindings : get(atom)) as typeof get);
    expect(press("о", "KeyJ")).toBe(false);
    expect(selectedRow()).toContain("#1 Crash");
  });

  it("ignores Shift+Escape and does not cascade repeated Escape dismissals", async () => {
    setup();
    await using _ = await desktop();
    state.snapshot = {
      workflows: [],
      runs: [run("a", "#1 Crash")],
      questions: [question("a", 1)],
    };
    state.references = {
      a: [
        {
          kind: "issue",
          key: "1",
          title: "#1 Crash",
          state: "open",
          address: { projectId: "proj-1", tracker: "github", scope: "pingdotgg/t3code", key: "1" },
          url: null,
          steps: [],
          origin: "trigger",
        },
      ],
    };
    const onCloseLinked = vi.fn();
    const onCloseRunDetail = vi.fn();
    const pressEscape = (init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
        ...init,
      });
      (document.activeElement ?? document.body).dispatchEvent(event);
      return event.defaultPrevented;
    };

    const props = (overrides?: {
      readonly runOpen?: boolean;
      readonly shownTab?: { readonly kind: string; readonly key: string } | null;
    }) => (
      <WorkflowInbox
        environmentId={environmentId}
        scope="needs-you"
        selectedRunId="a"
        runOpen={overrides?.runOpen ?? false}
        onOpenRunDetail={vi.fn()}
        onCloseRunDetail={onCloseRunDetail}
        onOpenRun={vi.fn()}
        shownTab={overrides?.shownTab ?? null}
        onOpenReference={vi.fn()}
        onCloseLinked={onCloseLinked}
        onOpenThread={vi.fn()}
        onOpenDefinitions={vi.fn()}
      />
    );

    await using screen = await render(props());
    await expect.element(screen.getByText("a: bug or intended?")).toBeVisible();
    const listbox = document.querySelector<HTMLElement>("[role=listbox]")!;

    // Arm a choice, then verify Shift+Escape does nothing from list, filter, reason, or button.
    await userEvent.keyboard("1");
    await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();
    expect(pressEscape({ shiftKey: true })).toBe(false);
    await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();

    const filterInput = screen.getByLabelText("Filter questions").element() as HTMLElement;
    filterInput.focus();
    expect(pressEscape({ shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(filterInput);
    expect(pressEscape({ repeat: true })).toBe(true);
    expect(document.activeElement).toBe(filterInput);

    // Holding Escape in filter leaves the field on the first press, then stops before disarming.
    expect(pressEscape()).toBe(true);
    expect(document.activeElement).toBe(listbox);
    expect(pressEscape({ repeat: true })).toBe(true);
    await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();

    // Holding Escape in reason field leaves the field on the first press, then stops before disarming.
    const reasonInput = screen.getByLabelText(/Reason for/).element() as HTMLElement;
    reasonInput.focus();
    expect(pressEscape({ shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(reasonInput);
    expect(pressEscape()).toBe(true);
    expect(document.activeElement).toBe(listbox);
    expect(pressEscape({ repeat: true })).toBe(true);
    await expect.element(screen.getByText("Answer Bug? Press", { exact: false })).toBeVisible();

    // A control button ignores Shift+Escape and repeated Escape.
    const choiceButton = screen.getByRole("button", { name: /Intended/ }).element() as HTMLElement;
    choiceButton.focus();
    expect(pressEscape({ shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(choiceButton);
    expect(pressEscape({ repeat: true })).toBe(true);
    expect(document.activeElement).toBe(choiceButton);

    // Returning to list and pressing unmodified Escape once disarms; repeated Escape with nothing to dismiss does not prevent default.
    expect(pressEscape()).toBe(true);
    expect(document.activeElement).toBe(listbox);
    expect(pressEscape()).toBe(true);
    await expect
      .element(screen.getByText("Answer Bug? Press", { exact: false }))
      .not.toBeInTheDocument();
    expect(pressEscape({ repeat: true })).toBe(false);

    // With linked item and run detail open, Shift+Escape and repeated Escape do not close either.
    await screen.rerender(props({ runOpen: true, shownTab: { kind: "issue", key: "1" } }));
    await expect.element(screen.getByText("Issue view pingdotgg/t3code#1")).toBeVisible();

    const viewerButton = screen
      .getByRole("button", { name: "Close issue" })
      .element() as HTMLElement;
    viewerButton.focus();
    expect(pressEscape({ shiftKey: true })).toBe(false);
    expect(pressEscape({ repeat: true })).toBe(true);
    expect(onCloseLinked).not.toHaveBeenCalled();

    const viewerRegion = viewerButton.closest<HTMLElement>("[role=region]")!;
    viewerRegion.focus();
    expect(pressEscape({ shiftKey: true })).toBe(false);
    expect(pressEscape({ repeat: true })).toBe(true);
    expect(onCloseLinked).not.toHaveBeenCalled();
    expect(pressEscape()).toBe(true);
    expect(onCloseLinked).toHaveBeenCalledTimes(1);

    listbox.focus();
    expect(pressEscape({ shiftKey: true })).toBe(false);
    expect(pressEscape({ repeat: true })).toBe(true);
    expect(onCloseLinked).toHaveBeenCalledTimes(1);
    expect(pressEscape()).toBe(true);
    expect(onCloseLinked).toHaveBeenCalledTimes(2);

    await screen.rerender(props({ runOpen: true, shownTab: null }));
    await expect.element(screen.getByText("Run detail #1 Crash")).toBeVisible();
    const runButton = screen
      .getByRole("button", { name: "Go to decision" })
      .element() as HTMLElement;
    runButton.focus();
    expect(pressEscape({ shiftKey: true })).toBe(false);
    expect(pressEscape({ repeat: true })).toBe(true);
    expect(onCloseRunDetail).not.toHaveBeenCalled();

    listbox.focus();
    expect(pressEscape({ shiftKey: true })).toBe(false);
    expect(pressEscape({ repeat: true })).toBe(true);
    expect(onCloseRunDetail).not.toHaveBeenCalled();
    expect(pressEscape()).toBe(true);
    expect(onCloseRunDetail).toHaveBeenCalledTimes(1);
  });
});
