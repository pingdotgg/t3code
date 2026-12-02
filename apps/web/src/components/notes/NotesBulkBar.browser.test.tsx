import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type IssueState,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ToastProvider, toastManager } from "~/components/ui/toast";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import type { useHandleNewThread } from "~/hooks/useHandleNewThread";
import "~/index.css";

import { act, clickWithFakeTimers, fakeTimers, render, type Screen } from "../../../test/render";

const calls = vi.hoisted(() => ({
  newThread: vi.fn<ReturnType<typeof useHandleNewThread>["handleNewThread"]>(),
  setState: vi.fn<(input: unknown, options?: { signal: AbortSignal }) => Promise<unknown>>(),
  refresh: vi.fn(),
  select: vi.fn(),
  project: true,
  canWrite: true,
}));

vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: calls.project ? { environmentId: local, projectId: widgets } : null,
    defaultProjectFallbackReady: true,
    handleNewThread: calls.newThread,
    routeDraftId: null,
    routeThreadRef: null,
  }),
}));

const allowed = Atom.make(true);
const denied = Atom.make(false);

vi.mock(import("~/state/issues"), async (original) => {
  const { issueEnvironment, ...actual } = await original();
  return {
    ...actual,
    issueEnvironment: {
      ...issueEnvironment,
      setState: {
        ...issueEnvironment.setState,
        permissionAtom: () => (calls.canWrite ? allowed : denied),
      },
      create: { ...issueEnvironment.create, permissionAtom: () => allowed },
    },
    refreshIssueLists: calls.refresh,
  };
});

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    useAtomCommand: ((command, options) =>
      command.label === "environment-data:issues:set-state"
        ? calls.setState
        : actual.useAtomCommand(command, options)) as typeof actual.useAtomCommand,
  };
});

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShells: () => [],
}));

import { NotesList } from "./NotesList";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const widgets = ProjectId.make("widgets");
const tracker = IssueTrackerKind.make("notes");
const now = new Date(2026, 11, 1, 14);
const open = { category: "open", name: "Open" } satisfies IssueState;
const done = { category: "closed", name: "Done" } satisfies IssueState;
const draftId = DraftId.make("notes-bulk-draft");
const draft = { draftId, threadId: ThreadId.make("notes-bulk-thread") };
const saved = AsyncResult.success(undefined);

function note(
  key: string,
  title: string,
  overrides: Partial<EnvironmentIssueEntry> = {},
): EnvironmentIssueEntry {
  const timestamp = new Date(2026, 11, 1, 9).toISOString();
  return {
    environmentId: local,
    projectId: widgets,
    projectTitle: "Widgets",
    tracker,
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    url: `file:///notes/${key}.md`,
    title,
    state: open,
    repository: "acme/widgets",
    createdAt: timestamp,
    updatedAt: timestamp,
    closedAt: null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...overrides,
  };
}

const battery = note("battery", "Check the battery");
const relay = note("relay", "Inspect the relay", { repository: "acme/relays" });
const toolbox = note("toolbox", "Label the toolbox", {
  createdAt: new Date(2026, 10, 30, 13).toISOString(),
});
const adapters = note("adapters", "Mail the adapters", { state: done });

function NotesFixture({ rows }: { readonly rows: ReadonlyArray<EnvironmentIssueEntry> }) {
  const [q, setQuery] = useState<string>();
  return (
    <NotesList
      listing={{
        available: true,
        rows,
        answered: true,
        isPending: false,
        error: null,
        query: q ?? "",
        firstEnvironmentId: local,
        folderErrors: [],
        retry: () => {},
      }}
      now={now}
      search={{ q, environmentId: undefined, projectId: undefined, key: undefined }}
      onQueryChange={setQuery}
      onSelect={calls.select}
      onOpenSetting={() => {}}
    />
  );
}

function setup({ project = true, canWrite = true } = {}) {
  calls.project = project;
  calls.canWrite = canWrite;
  calls.newThread.mockReset().mockResolvedValue(draft);
  calls.setState.mockReset().mockResolvedValue(saved);
  calls.refresh.mockReset();
  calls.select.mockReset();
  const registry = AtomRegistry.make();
  return {
    ui: (rows: ReadonlyArray<EnvironmentIssueEntry>) => (
      <RegistryContext value={registry}>
        <NotesFixture rows={rows} />
      </RegistryContext>
    ),
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().setNoteContexts(draftId, []);
      toastManager.close();
      registry.dispose();
    },
  };
}

const doing = { category: "open", name: "In progress" } satisfies IssueState;
const markedDone = (add: { mock: { calls: Array<[Parameters<typeof toastManager.add>[0]]> } }) =>
  add.mock.calls.map(([toast]) => toast).filter((toast) => toast.type === "success");
const stateCalls = () =>
  calls.setState.mock.calls.map(
    ([input]) => (input as { input: { key: string; state: string } }).input,
  );
const checkboxWrapper = (screen: Screen, title: string) =>
  tick(screen, title).element().parentElement!;

const button = (screen: Screen, name: string) => screen.getByRole("button", { name, exact: true });
const tick = (screen: Screen, title: string) =>
  screen.getByRole("checkbox", { name: `Select ${title}`, exact: true });
const start = (screen: Screen) => button(screen, "Start a thread");
const markDone = (screen: Screen) => button(screen, "Mark done");
const count = (screen: Screen, value: number) =>
  screen.getByText(`${value} selected`, { exact: true });
const pick = (screen: Screen, title: string) => clickWithFakeTimers(tick(screen, title));
const attachedNotes = () =>
  useComposerDraftStore.getState().getComposerDraft(draftId)?.noteContexts ?? [];

it("shows the exact count and both actions for two independent ticks, with ways to uncheck and clear", async () => {
  using notes = setup();
  const container = document.createElement("div");
  container.className = "flex h-96 w-80 flex-col";
  await using screen = await render(notes.ui([battery, relay, adapters]), { container });
  expect(start(screen).query()).toBeNull();
  expect(markDone(screen).query()).toBeNull();
  await button(screen, "Done · 1").click();
  expect(tick(screen, adapters.title).query()).toBeNull();

  await pick(screen, battery.title);
  await expect.element(count(screen, 1)).toBeVisible();
  await pick(screen, relay.title);
  await expect.element(count(screen, 2)).toBeVisible();
  await expect.element(start(screen)).toBeEnabled();
  await expect.element(markDone(screen)).toBeEnabled();
  const paneRect = container.getBoundingClientRect();
  const actionRect = start(screen).element().getBoundingClientRect();
  expect(paneRect.bottom - actionRect.bottom).toBeLessThanOrEqual(12);
  expect(actionRect.right).toBeLessThanOrEqual(paneRect.right);
  expect(calls.select).not.toHaveBeenCalled();

  await pick(screen, battery.title);
  await expect.element(count(screen, 1)).toBeVisible();
  await expect.element(tick(screen, battery.title)).not.toBeChecked();
  await expect.element(tick(screen, relay.title)).toBeChecked();
  await button(screen, "Clear selection").click();
  expect(start(screen).query()).toBeNull();
  await expect.element(tick(screen, relay.title)).not.toBeChecked();
});

it("drops all ticks on a new search and does not restore them when the search is cleared", async () => {
  using notes = setup();
  await using screen = await render(notes.ui([battery, relay]));
  await pick(screen, battery.title);
  await pick(screen, relay.title);
  const search = screen.getByRole("searchbox", { name: "Search notes", exact: true });
  await userEvent.fill(search, "relay");
  expect(start(screen).query()).toBeNull();
  await expect.element(tick(screen, relay.title)).not.toBeChecked();
  await expect.element(tick(screen, battery.title)).not.toBeChecked();

  await pick(screen, relay.title);
  await expect.element(count(screen, 1)).toBeVisible();
  await userEvent.fill(search, "");
  expect(start(screen).query()).toBeNull();
  await expect.element(tick(screen, battery.title)).not.toBeChecked();
  await expect.element(tick(screen, relay.title)).not.toBeChecked();
});

it("starts one draft with checklist lines and attached notes in visible day and repository order", async () => {
  using notes = setup();
  const opened = Promise.withResolvers<typeof draft>();
  calls.newThread.mockReturnValueOnce(opened.promise);
  await using screen = await render(notes.ui([toolbox, battery, relay, adapters]));
  await pick(screen, toolbox.title);
  await pick(screen, battery.title);
  await pick(screen, relay.title);
  const startButton = start(screen).element() as HTMLElement;
  await act(() => {
    startButton.click();
    startButton.click();
  });

  expect(calls.newThread).toHaveBeenCalledOnce();
  expect(calls.newThread.mock.calls[0]?.[0]).toEqual({
    environmentId: "local",
    projectId: "widgets",
  });
  expect(
    calls.newThread.mock.calls[0]?.[1]?.prompt?.split("\n").map((line) => ({
      prefix: line.slice(0, 6),
      labels: collectComposerContextReferences(line).map(({ label }) => label),
    })),
  ).toEqual([
    { prefix: "- [ ] ", labels: ["Inspect the relay"] },
    { prefix: "- [ ] ", labels: ["Check the battery"] },
    { prefix: "- [ ] ", labels: ["Label the toolbox"] },
  ]);
  expect(attachedNotes()).toEqual([]);
  await act(() => opened.resolve(draft));
  expect(attachedNotes().map(({ key }) => key)).toEqual(["relay", "battery", "toolbox"]);
  expect(start(screen).query()).toBeNull();
});

it("marks every selected note Done once and keeps the unticked note open", async () => {
  using notes = setup();
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  calls.setState.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const remoteRelay = { ...relay, environmentId: remote };
  const extra = note("bench", "Measure the bench");
  await using screen = await render(notes.ui([battery, remoteRelay, extra, adapters]));
  await pick(screen, battery.title);
  await pick(screen, remoteRelay.title);
  const markButton = markDone(screen).element() as HTMLElement;
  await act(() => {
    markButton.click();
    markButton.click();
  });
  expect(calls.setState.mock.calls.map(([input]) => input)).toEqual([
    {
      environmentId: "remote",
      input: {
        projectId: "widgets",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        key: "relay",
        state: "Done",
      },
    },
    {
      environmentId: "local",
      input: {
        projectId: "widgets",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        key: "battery",
        state: "Done",
      },
    },
  ]);
  await act(() => second.resolve(saved));
  await act(() => first.resolve(saved));
  expect(start(screen).query()).toBeNull();
  expect(tick(screen, battery.title).query()).toBeNull();
  expect(tick(screen, remoteRelay.title).query()).toBeNull();
  await expect.element(tick(screen, extra.title)).not.toBeChecked();
  await button(screen, "Done · 3").click();
  for (const title of ["Check the battery", "Inspect the relay", "Mail the adapters"]) {
    await expect.element(button(screen, title)).toBeVisible();
  }
  expect(calls.refresh.mock.calls.toSorted()).toEqual([["local"], ["remote"]]);
  const batteryRow = screen
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: "Check the battery", exact: true }) });
  await batteryRow.hover();
  await batteryRow.getByRole("button", { name: "Reopen", exact: true }).click();
  await expect.element(tick(screen, battery.title)).not.toBeChecked();
  expect(start(screen).query()).toBeNull();
});

it("keeps only failures selected and retries only those notes", async () => {
  using notes = setup();
  calls.setState.mockResolvedValueOnce(AsyncResult.fail(new Error("disk full")));
  await using screen = await render(<ToastProvider>{notes.ui([battery, relay])}</ToastProvider>);
  await pick(screen, battery.title);
  await pick(screen, relay.title);
  await clickWithFakeTimers(markDone(screen));

  await expect.element(count(screen, 1)).toBeVisible();
  await expect.element(tick(screen, relay.title)).toBeChecked();
  expect(tick(screen, battery.title).query()).toBeNull();
  await expect.element(button(screen, "Done · 1")).toBeVisible();
  await expect
    .element(page.getByText("The state could not be changed", { exact: true }))
    .toBeVisible();
  await expect.element(page.getByText("disk full", { exact: true })).toBeVisible();

  await clickWithFakeTimers(page.getByRole("button", { name: "Retry", exact: true }));
  expect(calls.setState.mock.calls.map(([input]) => input)).toEqual([
    expect.objectContaining({ input: expect.objectContaining({ key: "relay", state: "Done" }) }),
    expect.objectContaining({ input: expect.objectContaining({ key: "battery", state: "Done" }) }),
    expect.objectContaining({ input: expect.objectContaining({ key: "relay", state: "Done" }) }),
  ]);
  expect(start(screen).query()).toBeNull();
  await expect.element(button(screen, "Done · 2")).toBeVisible();
});

it("gives each note on the same machine its own write deadline", async () => {
  using notes = setup();
  using add = vi.spyOn(toastManager, "add").mockReturnValue("bulk-error");
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  calls.setState.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await using screen = await render(notes.ui([battery, relay]));
  using _timers = fakeTimers();
  await pick(screen, battery.title);
  await pick(screen, relay.title);
  await clickWithFakeTimers(markDone(screen));

  await act(() => vi.advanceTimersByTimeAsync(29_999));
  expect(calls.setState).toHaveBeenCalledOnce();
  await act(() => first.resolve(saved));
  expect(calls.setState).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(29_999));
  expect(calls.setState.mock.calls[1]?.[1]?.signal.aborted).toBe(false);
  await act(() => second.resolve(saved));
  expect(add.mock.calls.filter(([toast]) => toast.type === "error")).toEqual([]);
  expect(start(screen).query()).toBeNull();
  expect(button(screen, "Done · 2").element()).toBeInTheDocument();
  expect(calls.refresh.mock.calls).toEqual([["local"]]);
});

it("does not apply a stale Retry to the selection from the next search", async () => {
  using notes = setup();
  using add = vi.spyOn(toastManager, "add").mockReturnValue("bulk-error");
  calls.setState.mockResolvedValueOnce(AsyncResult.fail(new Error("disk full")));
  await using screen = await render(notes.ui([battery, relay]));
  await pick(screen, battery.title);
  await clickWithFakeTimers(markDone(screen));
  const retry = add.mock.calls[0]?.[0].actionProps?.onClick;
  if (!retry) throw new Error("Missing state-change retry");

  await userEvent.fill(screen.getByRole("searchbox", { name: "Search notes" }), "relay");
  await pick(screen, relay.title);
  await act(() => retry({} as Parameters<typeof retry>[0]));
  expect(calls.setState).toHaveBeenCalledOnce();
  await expect.element(tick(screen, relay.title)).toBeChecked();
  await expect.element(tick(screen, battery.title)).not.toBeChecked();
});

it("allows starting a thread for a read-only note and disables Mark done", async () => {
  using notes = setup({ canWrite: false });
  await using screen = await render(notes.ui([battery]));
  await pick(screen, battery.title);
  await expect.element(start(screen)).toBeEnabled();
  await expect.element(markDone(screen)).toBeDisabled();
  expect(calls.setState).not.toHaveBeenCalled();
});

it.each([
  { failure: "rejected", description: "draft route unavailable", callsExpected: 1, retry: true },
  {
    failure: "unopened",
    description: "The new thread could not be opened.",
    callsExpected: 1,
    retry: true,
  },
  {
    failure: "mixed machines",
    description: "These notes are on different machines. Select notes from one machine.",
    callsExpected: 0,
    retry: false,
  },
  { failure: "no project", description: "Pick a project first.", callsExpected: 0, retry: true },
])(
  "keeps the ticks when starting fails because of $failure",
  async ({ failure, description, callsExpected, retry }) => {
    using notes = setup({ project: failure !== "no project" });
    using add = vi.spyOn(toastManager, "add").mockReturnValue("thread-error");
    if (failure === "rejected")
      calls.newThread.mockRejectedValueOnce(new Error("draft route unavailable"));
    if (failure === "unopened") calls.newThread.mockResolvedValueOnce(null);
    const other = failure === "mixed machines" ? { ...relay, environmentId: remote } : relay;
    await using screen = await render(notes.ui([battery, other]));
    await pick(screen, battery.title);
    await pick(screen, other.title);
    await clickWithFakeTimers(start(screen));

    await expect.element(tick(screen, battery.title)).toBeChecked();
    await expect.element(tick(screen, other.title)).toBeChecked();
    await expect.element(count(screen, 2)).toBeVisible();
    expect(calls.newThread).toHaveBeenCalledTimes(callsExpected);
    expect(attachedNotes()).toEqual([]);
    expect(add).toHaveBeenCalledExactlyOnceWith({
      type: "error",
      title: "Could not start a thread",
      description,
      ...(retry ? { actionProps: { children: "Retry", onClick: expect.any(Function) } } : {}),
    });
  },
);

it("reports a thread timeout at 30 seconds and keeps the single tick", async () => {
  using notes = setup();
  using add = vi.spyOn(toastManager, "add").mockReturnValue("start-timeout");
  const late = Promise.withResolvers<null>();
  calls.newThread.mockReturnValueOnce(late.promise);
  await using screen = await render(notes.ui([battery]));
  using _timers = fakeTimers();

  await pick(screen, battery.title);
  await clickWithFakeTimers(start(screen));
  await act(() => vi.advanceTimersByTimeAsync(29_999));
  expect(add).not.toHaveBeenCalled();
  expect(start(screen).element()).toBeDisabled();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(add).toHaveBeenCalledExactlyOnceWith({
    type: "error",
    title: "Could not start a thread",
    description: "The server did not answer.",
    actionProps: { children: "Retry", onClick: expect.any(Function) },
  });
  expect(tick(screen, battery.title).element()).toHaveAttribute("aria-checked", "true");
  expect(start(screen).element()).toBeEnabled();
  await act(() => late.resolve(null));
  expect(add).toHaveBeenCalledOnce();
});

it("tells how many notes were marked done and restores each note's own previous state in parallel", async () => {
  using notes = setup();
  using add = vi.spyOn(toastManager, "add").mockReturnValue("bulk-marked");
  const started = { ...battery, state: doing };
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  await using screen = await render(notes.ui([started, relay]));
  await pick(screen, started.title);
  await pick(screen, relay.title);
  await clickWithFakeTimers(markDone(screen));

  const [toast, ...others] = markedDone(add);
  expect(others).toEqual([]);
  expect(toast).toMatchObject({
    type: "success",
    title: "Marked 2 notes done",
    actionProps: { children: "Undo" },
  });
  calls.setState.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const undo = toast!.actionProps!.onClick as () => void;
  await act(() => {
    undo();
    undo();
  });
  expect(stateCalls().slice(2)).toHaveLength(2);
  expect(stateCalls().slice(2)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ key: "battery", state: "In progress" }),
      expect.objectContaining({ key: "relay", state: "Open" }),
    ]),
  );
  await act(() => {
    first.resolve(saved);
    second.resolve(saved);
  });
  expect(calls.setState).toHaveBeenCalledTimes(4);
  expect(button(screen, "Done · 2").query()).toBeNull();
  await expect.element(tick(screen, started.title)).not.toBeChecked();
});

it("counts one note in the singular and restores only the notes whose write succeeded", async () => {
  using notes = setup();
  using add = vi.spyOn(toastManager, "add").mockReturnValue("partial");
  calls.setState.mockResolvedValueOnce(AsyncResult.fail(new Error("disk full")));
  await using screen = await render(notes.ui([battery, relay]));
  await pick(screen, battery.title);
  await pick(screen, relay.title);
  await clickWithFakeTimers(markDone(screen));

  expect(add.mock.calls.map(([toast]) => toast.type)).toEqual(["error", "success"]);
  const [toast] = markedDone(add);
  expect(toast?.title).toBe("Marked 1 note done");
  expect(stateCalls().map(({ key }) => key)).toEqual(["relay", "battery"]);
  await act(() => (toast!.actionProps!.onClick as () => void)());
  expect(stateCalls().slice(2)).toEqual([
    expect.objectContaining({ key: "battery", state: "Open" }),
  ]);
});

it("shows no success toast when every write in the batch fails", async () => {
  using notes = setup();
  using add = vi.spyOn(toastManager, "add").mockReturnValue("none");
  calls.setState.mockResolvedValue(AsyncResult.fail(new Error("disk full")));
  await using screen = await render(notes.ui([battery, relay]));
  await pick(screen, battery.title);
  await pick(screen, relay.title);
  await clickWithFakeTimers(markDone(screen));

  expect(markedDone(add)).toEqual([]);
  expect(add).toHaveBeenCalledOnce();
});

it("moves focus to the first remaining row once a bulk Mark done removes the bar", async () => {
  using notes = setup();
  const extra = note("bench", "Measure the bench");
  await using screen = await render(notes.ui([extra, battery, relay]));
  await pick(screen, battery.title);
  await pick(screen, relay.title);
  await markDone(screen).click();

  expect(start(screen).query()).toBeNull();
  expect(document.activeElement).toBe(button(screen, extra.title).element());
});

it("keeps the bar and its focus when a bulk Mark done partly fails", async () => {
  using notes = setup();
  calls.setState.mockResolvedValueOnce(AsyncResult.fail(new Error("disk full")));
  await using screen = await render(notes.ui([battery, relay]));
  await pick(screen, battery.title);
  await pick(screen, relay.title);
  await markDone(screen).click();

  await expect.element(count(screen, 1)).toBeVisible();
  expect(document.activeElement?.hasAttribute("data-note-primary")).toBe(false);
});

it("shows row checkboxes on hover or focus until one is ticked, then on every row", async () => {
  using notes = setup();
  await using screen = await render(notes.ui([battery, relay]));
  const search = screen.getByRole("searchbox", { name: "Search notes", exact: true });
  await userEvent.hover(search);
  const opacity = (title: string) => getComputedStyle(checkboxWrapper(screen, title)).opacity;
  expect(opacity(battery.title)).toBe("0");
  expect(opacity(relay.title)).toBe("0");

  await userEvent.hover(button(screen, battery.title));
  expect(opacity(battery.title)).toBe("1");
  expect(opacity(relay.title)).toBe("0");

  await pick(screen, battery.title);
  await userEvent.hover(search);
  expect(opacity(battery.title)).toBe("1");
  expect(opacity(relay.title)).toBe("1");
  expect(tick(screen, relay.title).element().getAttribute("aria-label")).toBe(
    `Select ${relay.title}`,
  );

  await button(screen, "Clear selection").click();
  await userEvent.hover(search);
  expect(opacity(relay.title)).toBe("0");
});
