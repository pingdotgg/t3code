import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListResult,
  type IssueState,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi, type MockInstance } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { ToastProvider, toastManager } from "~/components/ui/toast";
import "~/index.css";

import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import type { Screen } from "../../../test/render";

const calls = vi.hoisted(() => ({
  setState: vi.fn<(input: unknown, options?: { signal: AbortSignal }) => Promise<unknown>>(),
  create: vi.fn<(input: unknown, options?: { signal: AbortSignal }) => Promise<unknown>>(),
  list: vi.fn<(input: unknown, options?: { signal: AbortSignal }) => Promise<unknown>>(),
  refresh: vi.fn(),
  onSelect: vi.fn(),
  canWrite: true,
}));
const allowed = Atom.make(true);
const denied = Atom.make(false);

vi.mock(import("~/state/issues"), async (original) => {
  const { issueEnvironment, ...actual } = await original();
  const permissionAtom = () => (calls.canWrite ? allowed : denied);
  return {
    ...actual,
    issueEnvironment: {
      ...issueEnvironment,
      setState: { ...issueEnvironment.setState, permissionAtom },
      create: { ...issueEnvironment.create, permissionAtom },
    },
    refreshIssueLists: calls.refresh,
  };
});

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    useAtomCommand: ((command, options) => {
      if (command.label === "environment-data:issues:set-state") return calls.setState;
      if (command.label === "environment-data:issues:create") return calls.create;
      if (command.label === "environment-data:issues:list-page") return calls.list;
      return actual.useAtomCommand(command, options);
    }) as typeof actual.useAtomCommand,
  };
});

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShells: () => [],
}));

import { NotesList } from "./NotesList";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const tools = ProjectId.make("tools");
const widgets = ProjectId.make("widgets");
const now = new Date(2026, 11, 1, 14);
const open = { category: "open", name: "Open" } satisfies IssueState;
const done = { category: "closed", name: "Done" } satisfies IssueState;
const created = AsyncResult.success({
  key: "created-note",
  displayKey: "created-note",
  url: "file:///notes/created-note.md",
});
const noResult = AsyncResult.success(undefined);
const refused = AsyncResult.fail(new Error("disk full"));

function listing(entries: IssueListResult["entries"] = []) {
  return AsyncResult.success({ entries, errors: [], nextCursors: {}, trackers: [], viewers: {} });
}

function note(
  key: string,
  title: string,
  overrides: Partial<EnvironmentIssueEntry> = {},
): EnvironmentIssueEntry {
  const time = new Date(2026, 11, 1, 9).toISOString();
  return {
    environmentId: local,
    projectId: widgets,
    projectTitle: "Widgets",
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    url: `file:///notes/${key}.md`,
    title,
    state: open,
    repository: "acme/widgets",
    createdAt: time,
    updatedAt: time,
    closedAt: null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...overrides,
  };
}

const calibrate = note("shared-key", "Calibrate the monitor");
const bench = note("bench", "Measure the workbench");
const mailing = note("mail", "Mail the adapters", { state: done });
const yesterday = note("archive", "Archive the checklist", {
  state: done,
  createdAt: new Date(2026, 10, 30, 9).toISOString(),
});
const remoteNote = note("shared-key", "Improve the relay", {
  environmentId: remote,
  projectId: tools,
  createdAt: new Date(2026, 11, 1, 8).toISOString(),
});

function setup(canWrite = true) {
  calls.canWrite = canWrite;
  calls.setState.mockReset().mockResolvedValue(noResult);
  calls.create.mockReset().mockResolvedValue(created);
  calls.list.mockReset().mockResolvedValue(listing());
  calls.refresh.mockReset();
  calls.onSelect.mockReset();
  const registry = AtomRegistry.make();
  return {
    ui: (rows: ReadonlyArray<EnvironmentIssueEntry>) => (
      <RegistryContext value={registry}>
        <NotesList
          listing={{
            available: true,
            rows,
            answered: true,
            isPending: false,
            error: null,
            query: "",
            firstEnvironmentId: local,
            folderErrors: [],
            retry: () => {},
          }}
          now={now}
          search={{ q: undefined, environmentId: undefined, projectId: undefined, key: undefined }}
          onQueryChange={() => {}}
          onSelect={calls.onSelect}
          onOpenSetting={() => {}}
        />
      </RegistryContext>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

const day = (screen: Screen, name = "Today") => screen.getByRole("region", { name });
const repository = (screen: Screen, name = "acme/widgets") =>
  day(screen).getByRole("group", { name, exact: true });
const mark = (screen: Screen, title = calibrate.title) =>
  screen.getByRole("button", { name: `Mark done: ${title}`, exact: true });
const reopen = (screen: Screen) => day(screen).getByRole("button", { name: "Reopen", exact: true });
const count = (screen: Screen, value: number, name = "Today") =>
  day(screen, name).getByRole("button", { name: `Done · ${value}`, exact: true });
const inline = (screen: Screen, name?: string) =>
  repository(screen, name).getByRole("textbox", { name: "Add to today…", exact: true });

function submit(input: HTMLInputElement, key = "Enter", isComposing = false) {
  return act(() => {
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key, isComposing, bubbles: true }));
  });
}

function retryToast(add: MockInstance<typeof toastManager.add>, title: string) {
  expect(add).toHaveBeenCalledOnce();
  expect(add).toHaveBeenCalledWith({
    type: "error",
    title,
    description: expect.any(String),
    actionProps: { children: "Retry", onClick: expect.any(Function) },
  });
  const action = add.mock.calls[0]![0].actionProps;
  if (!action?.onClick) throw new Error("Missing Retry action");
  return () => act(() => action.onClick?.({} as Parameters<NonNullable<typeof action.onClick>>[0]));
}

describe("Notes list state actions", () => {
  it("moves only the chosen note into its day's Done count while the write and refresh are pending", async () => {
    using notes = setup();
    const response = Promise.withResolvers<unknown>();
    calls.setState.mockReturnValueOnce(response.promise);
    await using screen = await render(notes.ui([calibrate, remoteNote, mailing, yesterday]));

    await clickWithFakeTimers(mark(screen));
    expect(calls.setState.mock.calls[0]?.[0]).toEqual({
      environmentId: "local",
      input: {
        projectId: "widgets",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        key: "shared-key",
        state: "Done",
      },
    });
    expect(calls.onSelect).not.toHaveBeenCalled();
    expect(repository(screen).getByText(calibrate.title).query()).toBeNull();
    await expect.element(repository(screen).getByText(remoteNote.title)).toBeVisible();
    await expect.element(count(screen, 2)).toBeVisible();
    await expect.element(count(screen, 1, "Yesterday")).toBeVisible();
    await count(screen, 2).click();
    const completed = day(screen).getByText(calibrate.title);
    await expect.element(completed).toBeVisible();
    expect(getComputedStyle(completed.element()).textDecorationLine).toBe("line-through");
    const pendingRow = completed.element().closest("li")!;
    expect(
      (
        pendingRow.querySelector(
          'button[aria-disabled="true"],button:disabled',
        ) as HTMLButtonElement
      ).textContent,
    ).toBe("Reopen");
    expect(calls.refresh).not.toHaveBeenCalled();

    await act(() => response.resolve(noResult));
    expect(calls.refresh.mock.calls).toEqual([["local"]]);
    expect(repository(screen).getByText(calibrate.title).query()).toBeNull();
    await expect.element(count(screen, 2)).toBeVisible();

    await screen.rerender(
      notes.ui([{ ...calibrate, state: done }, remoteNote, mailing, yesterday]),
    );
    await screen.rerender(notes.ui([calibrate, remoteNote, mailing, yesterday]));
    await expect.element(repository(screen).getByText(calibrate.title)).toBeVisible();
    await expect.element(count(screen, 1)).toHaveAttribute("aria-expanded", "true");
  });

  it("expands and collapses each day independently and reveals Reopen on focus", async () => {
    using notes = setup();
    await using screen = await render(notes.ui([bench, mailing, yesterday]));
    expect(day(screen).getByText(mailing.title).query()).toBeNull();
    await expect.element(count(screen, 1)).toHaveAttribute("aria-expanded", "false");

    await count(screen, 1).click();
    await expect.element(count(screen, 1)).toHaveAttribute("aria-expanded", "true");
    const title = day(screen).getByRole("button", { name: mailing.title, exact: true });
    await expect.element(title).toBeVisible();
    await userEvent.tab();
    await expect.element(title).toHaveFocus();
    expect(getComputedStyle(reopen(screen).element().parentElement!).opacity).toBe("1");
    expect(day(screen, "Yesterday").getByText(yesterday.title).query()).toBeNull();

    await count(screen, 1, "Yesterday").click();
    await count(screen, 1).click();
    await expect.element(count(screen, 1)).toHaveAttribute("aria-expanded", "false");
    expect(day(screen).getByText(mailing.title).query()).toBeNull();
    await expect.element(day(screen, "Yesterday").getByText(yesterday.title)).toBeVisible();
  });

  it("reopens a completed note into its repository group and refreshes the correct environment", async () => {
    using notes = setup();
    const response = Promise.withResolvers<unknown>();
    calls.setState.mockReturnValueOnce(response.promise);
    await using screen = await render(notes.ui([bench, { ...remoteNote, state: done }]));

    await count(screen, 1).click();
    await day(screen).getByText(remoteNote.title).hover();
    expect(getComputedStyle(reopen(screen).element().parentElement!).opacity).toBe("1");
    await reopen(screen).click();
    expect(calls.setState.mock.calls[0]?.[0]).toEqual({
      environmentId: "remote",
      input: {
        projectId: "tools",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        key: "shared-key",
        state: "Open",
      },
    });
    await expect.element(repository(screen).getByText(remoteNote.title)).toBeVisible();
    await expect.element(mark(screen, remoteNote.title)).toBeDisabled();
    expect(count(screen, 1).query()).toBeNull();

    await act(() => response.resolve(noResult));
    expect(calls.refresh.mock.calls).toEqual([["remote"]]);
    await expect.element(mark(screen, remoteNote.title)).toBeEnabled();
  });

  it.each(["mark", "reopen"] as const)(
    "rolls back a refused %s and retries the same state change",
    async (action) => {
      using notes = setup();
      using add = vi.spyOn(toastManager, "add").mockReturnValue("write-error");
      calls.setState.mockResolvedValueOnce(refused);
      const marking = action === "mark";
      const target = marking ? calibrate : { ...calibrate, state: done };
      await using screen = await render(notes.ui([bench, target]));

      if (!marking) await clickWithFakeTimers(count(screen, 1));
      await clickWithFakeTimers(marking ? mark(screen) : reopen(screen));

      const retry = retryToast(add, "The state could not be changed");
      expect(add.mock.calls[0]?.[0].description).toBe("disk full");
      expect(calls.refresh).not.toHaveBeenCalled();
      await expect
        .element(
          marking
            ? repository(screen).getByText(target.title)
            : day(screen).getByText(target.title),
        )
        .toBeVisible();
      if (marking) expect(count(screen, 1).query()).toBeNull();
      else expect(repository(screen).getByText(target.title).query()).toBeNull();

      await retry();
      expect(calls.setState).toHaveBeenCalledTimes(2);
      expect(calls.setState.mock.calls[1]?.[0]).toMatchObject({
        environmentId: "local",
        input: { key: "shared-key", state: marking ? "Done" : "Open" },
      });
      expect(calls.refresh.mock.calls).toEqual([["local"]]);
    },
  );

  it.each(["mark", "reopen"] as const)(
    "rolls back a %s at 30 seconds and ignores the old answer after Retry",
    async (action) => {
      using notes = setup();
      using add = vi.spyOn(toastManager, "add").mockReturnValue("deadline");
      const late = Promise.withResolvers<unknown>();
      calls.setState.mockReturnValueOnce(late.promise);
      const marking = action === "mark";
      await using screen = await render(
        notes.ui([bench, { ...calibrate, state: marking ? open : done }]),
      );
      using _timers = fakeTimers();

      if (!marking) await clickWithFakeTimers(count(screen, 1));
      await clickWithFakeTimers(marking ? mark(screen) : reopen(screen));
      await act(() => vi.advanceTimersByTimeAsync(29_999));
      expect(add).not.toHaveBeenCalled();
      expect(calls.setState.mock.calls[0]?.[1]?.signal.aborted).toBe(false);
      if (marking) expect(count(screen, 1).element()).toBeInTheDocument();
      else expect(mark(screen).element()).toBeDisabled();

      await act(() => vi.advanceTimersByTimeAsync(1));
      const retry = retryToast(add, "The state could not be changed");
      expect(add.mock.calls[0]?.[0].description).toBe("The server did not answer.");
      expect(calls.setState.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
      if (marking) expect(mark(screen).element()).toBeEnabled();
      else expect(reopen(screen).element()).toBeEnabled();
      await retry();
      await act(() => late.resolve(refused));
      expect(add).toHaveBeenCalledOnce();
      expect(calls.refresh.mock.calls).toEqual([["local"]]);
      expect(calls.setState).toHaveBeenCalledTimes(2);
      if (marking) expect(count(screen, 1).element()).toBeInTheDocument();
      else expect(mark(screen).element()).toBeEnabled();
    },
  );
});

describe("Add to today", () => {
  it("creates in the oldest row's environment and project, clears the input, and accepts a second Enter", async () => {
    using notes = setup();
    const response = Promise.withResolvers<unknown>();
    calls.create.mockReturnValueOnce(response.promise);
    await using screen = await render(
      notes.ui([calibrate, remoteNote, { ...yesterday, state: open }]),
    );
    const input = inline(screen);
    const element = input.element() as HTMLInputElement;
    expect(day(screen, "Yesterday").getByRole("textbox").query()).toBeNull();

    await userEvent.fill(input, "  Tune the relay  ");
    await submit(element);
    await expect.element(input).toHaveValue("  Tune the relay  ");
    await expect.element(input).toBeDisabled();
    await submit(element);
    expect(calls.create).toHaveBeenCalledOnce();
    expect(calls.create.mock.calls[0]?.[0]).toEqual({
      environmentId: "remote",
      input: {
        projectId: "tools",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        title: "Tune the relay",
        body: "",
        labels: [],
        assignees: [],
        repository: "acme/widgets",
      },
    });

    await act(() => response.resolve(created));
    await expect.element(input).toHaveValue("");
    await expect.element(input).toHaveFocus();
    await userEvent.fill(input, "Check the cables");
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveValue("");
    await expect.element(input).toHaveFocus();
    expect(calls.create).toHaveBeenCalledTimes(2);
    expect(calls.create.mock.calls[1]?.[0]).toMatchObject({ input: { title: "Check the cables" } });
    expect(calls.refresh.mock.calls).toEqual([["remote"], ["remote"]]);
  });

  it("creates a note with no repository under the null group", async () => {
    using notes = setup();
    await using screen = await render(
      notes.ui([note("switches", "Label the switches", { repository: undefined })]),
    );
    const input = inline(screen, "No repository");
    await userEvent.fill(input, "Pack spare cable");
    await userEvent.keyboard("{Enter}");

    expect(calls.create.mock.calls[0]?.[0]).toEqual({
      environmentId: "local",
      input: {
        projectId: "widgets",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        title: "Pack spare cable",
        body: "",
        labels: [],
        assignees: [],
      },
    });
    await expect.element(input).toHaveValue("");
    await expect.element(input).toHaveFocus();
  });

  it("ignores empty and whitespace-only Enter, leaves composing Enter alone, and clears on Escape", async () => {
    using notes = setup();
    await using screen = await render(notes.ui([bench]));
    const input = inline(screen);
    const element = input.element() as HTMLInputElement;
    await submit(element);
    await userEvent.fill(input, "  ");
    await submit(element);
    expect(element.value).toBe("  ");
    await userEvent.fill(input, "未確定");
    await submit(element, "Enter", true);
    expect(element.value).toBe("未確定");
    await submit(element, "Escape");
    expect(element.value).toBe("");
    expect(calls.create).not.toHaveBeenCalled();
  });

  it("does not start writes from a read-only environment", async () => {
    using notes = setup(false);
    await using screen = await render(notes.ui([bench, mailing]));
    await expect.element(mark(screen, bench.title)).toBeDisabled();
    await expect.element(inline(screen)).toBeDisabled();
    await count(screen, 1).click();
    await expect.element(reopen(screen)).toBeDisabled();
    expect(calls.create).not.toHaveBeenCalled();
    expect(calls.setState).not.toHaveBeenCalled();
  });

  it("restores the full title after a rejection and retries it without losing focus", async () => {
    using notes = setup();
    calls.create.mockResolvedValueOnce(refused);
    await using screen = await render(<ToastProvider>{notes.ui([bench])}</ToastProvider>);
    const input = inline(screen);
    await userEvent.fill(input, "  Order adapters  ");
    await submit(input.element() as HTMLInputElement);

    await expect.element(page.getByText("The note could not be saved.")).toBeVisible();
    await expect.element(page.getByText("disk full")).toBeVisible();
    await expect.element(input).toHaveValue("  Order adapters  ");
    await expect.element(input).toBeEnabled();
    expect(calls.refresh).not.toHaveBeenCalled();
    await page.getByRole("button", { name: "Retry" }).click();
    expect(calls.create.mock.calls[1]?.[0]).toEqual(calls.create.mock.calls[0]?.[0]);
    expect(calls.refresh.mock.calls).toEqual([["local"]]);
    await expect.element(input).toHaveValue("");
    await expect.element(input).toHaveFocus();
  });

  it("ignores an old Retry after the user clears and retypes the same title", async () => {
    using notes = setup();
    using add = vi.spyOn(toastManager, "add").mockReturnValue("old-retry");
    calls.create.mockResolvedValueOnce(refused);
    await using screen = await render(notes.ui([bench]));
    const input = inline(screen);
    const element = input.element() as HTMLInputElement;
    await userEvent.fill(input, "Order adapters");
    await submit(element);
    const retry = retryToast(add, "The note could not be saved.");

    await submit(element, "Escape");
    await userEvent.fill(input, "Order adapters");
    await retry();

    expect(calls.create).toHaveBeenCalledOnce();
    expect(element.value).toBe("Order adapters");
    await submit(element);
    expect(calls.create).toHaveBeenCalledTimes(2);
    expect(element.value).toBe("");
  });

  it("restores the title at 30 seconds and lets Retry take the late response instead of creating again", async () => {
    using notes = setup();
    using add = vi.spyOn(toastManager, "add").mockReturnValue("create-deadline");
    const late = Promise.withResolvers<unknown>();
    calls.create.mockReturnValueOnce(late.promise);
    await using screen = await render(notes.ui([bench]));
    const input = inline(screen);
    await userEvent.fill(input, "Order adapters");
    const element = input.element() as HTMLInputElement;
    using _timers = fakeTimers();

    await submit(element);
    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(add).not.toHaveBeenCalled();
    expect(element).toBeDisabled();
    expect(element.value).toBe("Order adapters");
    await act(() => vi.advanceTimersByTimeAsync(1));

    const retry = retryToast(add, "The note could not be saved.");
    expect(add.mock.calls[0]?.[0].description).toBe("The server did not answer.");
    expect(calls.create.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
    expect(element).toBeEnabled();
    expect(element.value).toBe("Order adapters");
    await retry();
    expect(calls.create).toHaveBeenCalledOnce();
    expect(element).toBeDisabled();
    expect(element.value).toBe("Order adapters");
    await act(() => late.resolve(created));
    expect(calls.create).toHaveBeenCalledOnce();
    expect(element.value).toBe("");
    expect(calls.refresh.mock.calls).toEqual([["local"]]);
    expect(add).toHaveBeenCalledOnce();
    expect(element).toHaveFocus();
  });

  it("recognizes a create whose reply was lost before sending another create on Retry", async () => {
    using notes = setup();
    using add = vi.spyOn(toastManager, "add").mockReturnValue("lost-reply");
    const older = note("older", "Order adapters");
    const committed = note("written", "Order adapters");
    calls.list
      .mockResolvedValueOnce(listing([older]))
      .mockResolvedValueOnce(listing([older, committed]));
    calls.create.mockReturnValueOnce(new Promise(() => {}));
    await using screen = await render(notes.ui([bench, older]));
    const input = inline(screen);
    await userEvent.fill(input, "Order adapters");
    const element = input.element() as HTMLInputElement;
    using _timers = fakeTimers();

    await submit(element);
    expect(calls.list.mock.calls[0]?.[0]).toEqual({
      environmentId: "local",
      input: {
        projectId: "widgets",
        state: "all",
        host: "notes",
        limit: 200,
        sort: "created",
        refresh: true,
      },
    });
    expect(calls.create).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(element.value).toBe("Order adapters");

    await retryToast(add, "The note could not be saved.")();
    expect(calls.list).toHaveBeenCalledTimes(2);
    expect(calls.create).toHaveBeenCalledOnce();
    expect(element.value).toBe("");
    expect(element).toHaveFocus();
    expect(calls.refresh.mock.calls).toEqual([["local"]]);
  });

  it("can intentionally create two distinct notes with identical titles", async () => {
    using notes = setup();
    calls.list
      .mockResolvedValueOnce(listing([bench]))
      .mockResolvedValueOnce(listing([bench, note("first", "Order adapters")]));
    await using screen = await render(notes.ui([bench]));
    const input = inline(screen);

    for (const _ of [1, 2]) {
      await userEvent.fill(input, "Order adapters");
      await userEvent.keyboard("{Enter}");
      await expect.element(input).toHaveValue("");
    }

    expect(calls.create).toHaveBeenCalledTimes(2);
    expect(calls.refresh.mock.calls).toEqual([["local"], ["local"]]);
  });

  it("bounds the read before a create and retries without leaving the draft disabled", async () => {
    using notes = setup();
    using add = vi.spyOn(toastManager, "add").mockReturnValue("read-deadline");
    calls.list.mockReturnValueOnce(new Promise(() => {}));
    await using screen = await render(notes.ui([bench]));
    const input = inline(screen);
    await userEvent.fill(input, "Order adapters");
    const element = input.element() as HTMLInputElement;
    using _timers = fakeTimers();

    await submit(element);
    expect(element).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(element).toBeEnabled();
    expect(element.value).toBe("Order adapters");
    expect(calls.create).not.toHaveBeenCalled();
    await retryToast(add, "The note could not be saved.")();
    expect(calls.create).toHaveBeenCalledOnce();
    expect(element.value).toBe("");
  });

  it("keeps the draft when the notes folder could not be read before creating", async () => {
    using notes = setup();
    using add = vi.spyOn(toastManager, "add").mockReturnValue("folder-error");
    calls.list.mockResolvedValueOnce(
      AsyncResult.success({
        ...listing().value,
        errors: [{ projectId: widgets, projectTitle: "Widgets", message: "folder unreadable" }],
      }),
    );
    await using screen = await render(notes.ui([bench]));
    const input = inline(screen);
    await userEvent.fill(input, "Order adapters");
    await submit(input.element() as HTMLInputElement);

    const retry = retryToast(add, "The note could not be saved.");
    expect(add.mock.calls[0]?.[0].description).toBe("folder unreadable");
    expect(calls.create).not.toHaveBeenCalled();
    await expect.element(input).toHaveValue("Order adapters");
    await retry();
    expect(calls.create).toHaveBeenCalledOnce();
    await expect.element(input).toHaveValue("");
  });
});
