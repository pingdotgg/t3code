import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";

import { toastManager } from "~/components/ui/toast";
import { NOTE_DRAG_MIME } from "~/lib/noteContext";
import { act, render } from "../../../test/render";

const selectedIssue = {
  who: "all",
  status: "open",
  selectedEnvironmentId: "env-1",
  selectedProjectId: "project-1",
  tracker: "github",
  scope: "owner/repo",
  key: "7",
} as const;
const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  loadPage:
    vi.fn<
      (request: { input: IssueListInput }) => Promise<AsyncResult.AsyncResult<IssueListResult>>
    >(),
  registry: null as unknown as AtomRegistry.AtomRegistry,
  search: null as Record<string, unknown> | null,
  listPending: false,
  listError: null as string | null,
  retry: vi.fn(),
  newThread: vi.fn(),
  addNotes: vi.fn(),
  openCapture: vi.fn(),
  defaultProjectRef: null as unknown,
  serverConfigs: new Map<string, unknown>(),
}));
const environmentId = EnvironmentId.make("env-1");
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]);

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => state.search ?? selectedIssue) as never,
}));
vi.mock(import("~/state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        serverConfig: { environment: { capabilities: { issues: true } } },
      },
    ],
  })) as never,
  useIssuesSupported: () => true,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: (() => state.serverConfigs) as never,
}));
vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useHandleNewThread: (() => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: state.defaultProjectRef,
    handleNewThread: state.newThread,
  })) as never,
}));
vi.mock(import("~/components/issue/NoteCaptureDialog"), async (original) => ({
  ...(await original()),
  openNoteCapture: state.openCapture as never,
}));
vi.mock(import("~/state/issues"), async (original) => ({
  ...(await original()),
  useIssueList: () => ({
    answers: useAtomValue(answers),
    readAnswers: () => state.registry.get(answers),
    isPending: state.listPending,
    error: state.listError,
    refresh: () => {},
    reload: () => {},
    retry: state.retry,
  }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => {
  const { useAtomCommand } = await original();
  const { issueEnvironment } = await import("~/state/issues");
  return {
    useAtomCommand: (command, options) =>
      Object.is(command, issueEnvironment.listPage)
        ? (state.loadPage as never)
        : useAtomCommand(command, options),
  };
});

import {
  ISSUES_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { useComposerDraftStore } from "~/composerDraftStore";
import { IssuesPage } from "./IssuesPage";

function setup() {
  state.navigate.mockReset();
  state.loadPage.mockReset();
  state.search = null;
  state.listPending = false;
  state.listError = null;
  state.retry.mockReset();
  state.newThread.mockReset();
  state.addNotes.mockReset();
  useComposerDraftStore.setState({ addNoteContexts: state.addNotes as never });
  state.openCapture.mockReset();
  state.defaultProjectRef = null;
  state.serverConfigs = new Map();
  const registry = AtomRegistry.make();
  state.registry = registry;
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  return { registry, [Symbol.dispose]: () => registry.dispose() };
}

const panelSurfaces = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ISSUES_PANEL_REF).surfaces;

describe("IssuesPage shortcuts", () => {
  it("closes the active issue tab on the right panel close shortcut", async () => {
    using _setup = setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using _screen = await render(<IssuesPage />);
    expect(panelSurfaces()).toHaveLength(1);

    await act(() => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });

    expect(panelSurfaces()).toEqual([]);
    expect(state.navigate).toHaveBeenCalledOnce();
    expect(state.navigate).toHaveBeenCalledWith({ search: { who: "all", status: "open" } });
  });
});

const cursorKey = "github.com owner/repo";

function issuePage(key: string, title: string, next: string): IssueListResult {
  const tracker = IssueTrackerKind.make("github");
  return {
    viewers: {},
    trackers: [
      {
        tracker,
        host: "github.com",
        projectCount: 1,
        configured: true,
        capabilities: null,
        detail: null,
      },
    ],
    errors: [],
    entries: [
      {
        tracker,
        host: "github.com",
        scope: "owner/repo",
        key,
        displayKey: `#${key}`,
        title,
        url: `https://github.com/owner/repo/issues/${key}`,
        projectId: ProjectId.make("project-1"),
        projectTitle: "repo",
        state: { category: "open", name: "Open" },
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
        closedAt: null,
        author: null,
        assignees: [],
        labels: [],
        commentCount: 0,
      },
    ],
    nextCursors: { [cursorKey]: next },
  };
}

it("ignores a continuation that settles before React renders the published refresh", async () => {
  using setupState = setup();
  const { registry } = setupState;
  registry.set(answers, [[environmentId, issuePage("1", "Old first page", "old-2")]]);
  const late = Promise.withResolvers<AsyncResult.AsyncResult<IssueListResult>>();
  state.loadPage
    .mockResolvedValueOnce(AsyncResult.success(issuePage("2", "Old second page", "old-3")))
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(AsyncResult.success(issuePage("5", "Refreshed second page", "new-3")))
    .mockResolvedValue(AsyncResult.success(issuePage("6", "Unexpected third page", "new-4")));
  // Hold the first-page notification until the pending command has completed. The
  // registry value is still available synchronously to code applying the response.
  const subscribe = registry.subscribe.bind(registry);
  let deliverRefresh: (() => void) | undefined;
  using _subscription = vi
    .spyOn(registry, "subscribe")
    .mockImplementation((atom, notify, options) =>
      subscribe(
        atom,
        (value) => {
          if (atom === answers) deliverRefresh = () => notify(value);
          else notify(value);
        },
        options,
      ),
    );
  await using screen = await render(
    <RegistryContext value={registry}>
      <IssuesPage />
    </RegistryContext>,
  );
  const loadMore = screen.getByRole("button", { name: "Load more", exact: true });
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByText("Old second page")).toBeVisible();
  await act(() => (loadMore.element() as HTMLButtonElement).click());
  await expect.element(screen.getByRole("button", { name: "Loading…" })).toBeVisible();
  await act(() => {
    registry.set(answers, [[environmentId, issuePage("4", "Refreshed first page", "new-2")]]);
    late.resolve(AsyncResult.success(issuePage("3", "Delayed third page", "old-4")));
  });
  await expect
    .element(screen.getByRole("button", { name: "Loading…", exact: true }))
    .not.toBeInTheDocument();
  expect(deliverRefresh).toBeTypeOf("function");
  await act(() => deliverRefresh?.());

  await expect.element(screen.getByText("Refreshed first page")).toBeVisible();
  expect(screen.getByText("Refreshed second page").element()).toBeVisible();
  expect(screen.getByText("Old first page").query()).toBeNull();
  expect(screen.getByText("Delayed third page").query()).toBeNull();
  expect(state.loadPage.mock.calls.map(([request]) => request.input.cursors?.[cursorKey])).toEqual([
    "old-2",
    "old-3",
    "new-2",
  ]);
});

/** Runs the 30-second no-answer deadline at once, leaving every other timer alone. */
function answerDeadlineAtOnce() {
  const realSetTimeout = globalThis.setTimeout;
  return vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation(((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
      realSetTimeout(handler, delay === 30_000 ? 0 : delay, ...args)) as never);
}

const notesSearch = { who: "all", status: "open" } as const;
const noteKey = (suffix: string) => `2026-12-01-${suffix}`;

function noteEntry(
  suffix: string,
  title: string,
  updatedAt: string,
  extra: {
    repository?: string;
    state?: { category: "open" | "closed"; name: string };
    labels?: ReadonlyArray<string>;
  } = {},
): IssueListResult["entries"][number] {
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key: noteKey(suffix),
    displayKey: noteKey(suffix),
    title,
    url: `file:///notes/${noteKey(suffix)}.md`,
    projectId: ProjectId.make("project-1"),
    projectTitle: "repo",
    state: extra.state ?? { category: "open", name: "Open" },
    createdAt: updatedAt,
    updatedAt,
    closedAt: null,
    author: null,
    assignees: [],
    labels: (extra.labels ?? []).map((name) => ({ name, color: null, description: null })),
    commentCount: 0,
    ...(extra.repository === undefined ? {} : { repository: extra.repository }),
  };
}

function notesPage(
  entries: IssueListResult["entries"],
  errors: IssueListResult["errors"] = [],
): IssueListResult {
  return {
    viewers: {},
    trackers: [
      {
        tracker: IssueTrackerKind.make("notes"),
        host: "notes",
        projectCount: 1,
        configured: true,
        capabilities: null,
        detail: null,
      },
    ],
    errors,
    entries,
    nextCursors: {},
  };
}

const alpha = noteEntry("aaaaaaaa", "Alpha", "2026-12-03T00:00:00.000Z", {
  repository: "acme/api",
  labels: ["bug"],
});
const beta = noteEntry("bbbbbbbb", "Beta", "2026-12-02T00:00:00.000Z", {
  state: { category: "closed", name: "Done" },
});
const gamma = noteEntry("cccccccc", "Gamma", "2026-12-01T00:00:00.000Z", {
  repository: "acme/api",
});

function showNotes(registry: AtomRegistry.AtomRegistry, page: IssueListResult) {
  state.search = notesSearch;
  registry.set(answers, [[environmentId, page]]);
}

describe("IssuesPage notes", () => {
  it("lists each note under the Notes source with its title, state, repository and labels", async () => {
    using setupState = setup();
    showNotes(setupState.registry, notesPage([alpha, beta]));
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );

    await expect.element(screen.getByRole("heading", { name: "Notes", level: 2 })).toBeVisible();
    const first = screen.getByRole("button", { name: /Alpha/ });
    await expect.element(first).toBeVisible();
    await expect.element(first.getByText("acme/api")).toBeVisible();
    await expect.element(first.getByRole("img", { name: "Open" })).toBeInTheDocument();
    await expect.element(first.getByText("bug")).toBeInTheDocument();
    const second = screen.getByRole("button", { name: /Beta/ });
    await expect.element(second.getByRole("img", { name: "Done" })).toBeInTheDocument();
  });

  it("starts a thread with the ticked notes in list order, however they were ticked", async () => {
    using setupState = setup();
    showNotes(setupState.registry, notesPage([alpha, beta, gamma]));
    const draftId = "draft-1";
    state.defaultProjectRef = { environmentId, projectId: ProjectId.make("project-1") };
    state.newThread.mockResolvedValue({ draftId, threadId: "thread-1" });
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    const start = screen.getByRole("button", { name: "Start a thread with these" });
    await expect.element(start).toBeDisabled();

    await act(() =>
      (screen.getByRole("checkbox", { name: "Select Gamma" }).element() as HTMLElement).click(),
    );
    await act(() =>
      (screen.getByRole("checkbox", { name: "Select Alpha" }).element() as HTMLElement).click(),
    );
    await expect.element(start).toBeEnabled();
    await act(() => (start.element() as HTMLButtonElement).click());

    await vi.waitFor(() => expect(state.addNotes).toHaveBeenCalledOnce());
    expect(state.newThread).toHaveBeenCalledOnce();
    const [projectRef, options] = state.newThread.mock.calls[0]! as [unknown, { prompt: string }];
    expect(projectRef).toEqual(state.defaultProjectRef);
    const lines = options.prompt.split("\n");
    expect(lines.map((line) => line.startsWith("- [ ] "))).toEqual([true, true]);
    expect(
      lines.map((line) => collectComposerContextReferences(line).map(({ label }) => label)),
    ).toEqual([["Alpha"], ["Gamma"]]);
    const [target, attached] = state.addNotes.mock.calls[0]! as [unknown, Array<{ key: string }>];
    expect(target).toBe(draftId);
    expect(attached.map((note) => note.key)).toEqual([noteKey("aaaaaaaa"), noteKey("cccccccc")]);
    await expect.element(start).toBeDisabled();
  });

  it("drops the ticks when the filters change", async () => {
    using setupState = setup();
    showNotes(setupState.registry, notesPage([alpha, gamma]));
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await act(() =>
      (screen.getByRole("checkbox", { name: "Select Alpha" }).element() as HTMLElement).click(),
    );
    await expect
      .element(screen.getByRole("button", { name: "Start a thread with these" }))
      .toBeEnabled();

    await act(() => {
      state.search = { who: "all", status: "closed" };
      setupState.registry.set(answers, [[environmentId, notesPage([alpha, gamma])]]);
    });

    await expect
      .element(screen.getByRole("button", { name: "Start a thread with these" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("checkbox", { name: "Select Alpha" })).not.toBeChecked();
  });

  it("leaves the notes ticked and offers Retry when the thread never opens", async () => {
    using setupState = setup();
    const timers = answerDeadlineAtOnce();
    const add = vi.spyOn(toastManager, "add");
    try {
      showNotes(setupState.registry, notesPage([alpha]));
      state.defaultProjectRef = { environmentId, projectId: ProjectId.make("project-1") };
      state.newThread.mockReturnValue(new Promise(() => {}));
      await using screen = await render(
        <RegistryContext value={setupState.registry}>
          <IssuesPage />
        </RegistryContext>,
      );
      await act(() =>
        (screen.getByRole("checkbox", { name: "Select Alpha" }).element() as HTMLElement).click(),
      );
      await act(() =>
        (
          screen
            .getByRole("button", { name: "Start a thread with these" })
            .element() as HTMLButtonElement
        ).click(),
      );

      await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
      expect(state.addNotes).not.toHaveBeenCalled();
      const toast = add.mock.calls[0]![0] as {
        type: string;
        actionProps: { children: string; onClick: () => void };
      };
      expect(toast.type).toBe("error");
      expect(toast.actionProps.children).toBe("Retry");
      await expect.element(screen.getByRole("checkbox", { name: "Select Alpha" })).toBeChecked();
      toast.actionProps.onClick();
      expect(state.newThread).toHaveBeenCalledTimes(2);
    } finally {
      add.mockRestore();
      timers.mockRestore();
    }
  });

  it("groups by repository with the notes that name none under No repository", async () => {
    using setupState = setup();
    showNotes(setupState.registry, notesPage([alpha, beta, gamma]));
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    expect(screen.getByRole("group", { name: "No repository" }).query()).toBeNull();

    await act(() =>
      (
        screen.getByRole("button", { name: "Group by repository" }).element() as HTMLElement
      ).click(),
    );

    const none = screen.getByRole("group", { name: "No repository" });
    await expect.element(none.getByText("Beta")).toBeVisible();
    expect(none.getByText("Alpha").query()).toBeNull();
    const named = screen.getByRole("group", { name: "acme/api" });
    await expect.element(named.getByText("Alpha")).toBeVisible();
    await expect.element(named.getByText("Gamma")).toBeVisible();
  });

  it("carries the note on a drag from its row", async () => {
    using setupState = setup();
    showNotes(setupState.registry, notesPage([alpha]));
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(screen.getByText("Alpha")).toBeVisible();
    const row = screen.container.querySelector<HTMLElement>('[draggable="true"]')!;
    const dataTransfer = new DataTransfer();

    await act(() => {
      row.dispatchEvent(new DragEvent("dragstart", { dataTransfer, bubbles: true }));
    });

    expect(JSON.parse(dataTransfer.getData(NOTE_DRAG_MIME))).toMatchObject({
      tracker: "notes",
      host: "notes",
      scope: "notes",
      key: noteKey("aaaaaaaa"),
      title: "Alpha",
    });
  });

  it("shows the loading skeleton, then the notes", async () => {
    using setupState = setup();
    state.search = notesSearch;
    state.listPending = true;
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.getByText("Alpha").query()).toBeNull();

    state.listPending = false;
    await act(() => setupState.registry.set(answers, [[environmentId, notesPage([alpha])]]));

    await expect.element(screen.getByText("Alpha")).toBeVisible();
    expect(screen.getByRole("status").query()).toBeNull();
  });

  it("offers New note from an empty folder, and names the folder with a way to Settings", async () => {
    using setupState = setup();
    showNotes(setupState.registry, notesPage([]));
    state.search = { who: "all", status: "all" };
    state.serverConfigs = new Map([
      [environmentId, { settings: { notesDirectory: "/data/my notes" } }],
    ]);
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );
    await expect.element(screen.getByText("No notes yet")).toBeVisible();
    await expect.element(screen.getByText("/data/my notes")).toBeVisible();

    await act(() =>
      (screen.getByRole("button", { name: "New note" }).element() as HTMLElement).click(),
    );
    expect(state.openCapture).toHaveBeenCalledOnce();
    await act(() =>
      (screen.getByRole("button", { name: "Change in Settings" }).element() as HTMLElement).click(),
    );
    expect(state.navigate).toHaveBeenCalledWith({ to: "/settings/source-control" });
  });

  it("blames the filters, not an empty folder, when a filtered list has no notes", async () => {
    using setupState = setup();
    showNotes(setupState.registry, notesPage([]));
    state.search = { who: "all", status: "closed" };
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );

    await expect.element(screen.getByText("No notes under these filters.")).toBeVisible();
    expect(screen.getByText("No notes yet").query()).toBeNull();
    await act(() =>
      (screen.getByRole("button", { name: "New note" }).element() as HTMLElement).click(),
    );
    expect(state.openCapture).toHaveBeenCalledOnce();
  });

  it("shows an unreadable folder's error with its path, a Retry that reloads, and a way to Settings", async () => {
    using setupState = setup();
    showNotes(
      setupState.registry,
      notesPage(
        [],
        [
          {
            projectId: ProjectId.make("project-1"),
            projectTitle: "repo",
            message: "EACCES: permission denied, scandir '/data/my notes'",
          },
        ],
      ),
    );
    state.serverConfigs = new Map([
      [environmentId, { settings: { notesDirectory: "/data/my notes" } }],
    ]);
    await using screen = await render(
      <RegistryContext value={setupState.registry}>
        <IssuesPage />
      </RegistryContext>,
    );

    await expect.element(screen.getByText(/EACCES: permission denied/)).toBeVisible();
    await expect.element(screen.getByText("/data/my notes", { exact: true })).toBeVisible();
    expect(screen.getByText("No notes yet").query()).toBeNull();
    await act(() =>
      (screen.getByRole("button", { name: "Retry" }).element() as HTMLElement).click(),
    );
    expect(state.retry).toHaveBeenCalledOnce();
    await act(() =>
      (screen.getByRole("button", { name: "Change in Settings" }).element() as HTMLElement).click(),
    );
    expect(state.navigate).toHaveBeenCalledWith({ to: "/settings/source-control" });
  });
});
