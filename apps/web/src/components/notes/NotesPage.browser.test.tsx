import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { IssueListTarget } from "@t3tools/client-runtime/state/issues";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ThreadId,
  type IssueListResult,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { NOTE_DRAG_MIME } from "~/lib/noteContext";
import { makeThreadFixture } from "~/test-fixtures";
import type { Thread } from "~/types";
import { act, render } from "../../../test/render";

import type { NotesSearch } from "./notesSearch.logic";

const environmentId = EnvironmentId.make("env-notes");
const projectId = ProjectId.make("project-notes");
const NO_SEARCH: NotesSearch = {
  q: undefined,
  environmentId: undefined,
  projectId: undefined,
  key: undefined,
};
// Local wall-clock times, so the calendar day of each fixture holds in any time zone.
const NOW = new Date(2026, 11, 1, 15, 0);

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  registry: null as unknown as AtomRegistry.AtomRegistry,
  listPending: false,
  listError: null as string | null,
  issuesSupported: true,
  retry: vi.fn(),
  refresh: vi.fn(),
  openCapture: vi.fn(),
  targets: [] as ReadonlyArray<IssueListTarget>,
  serverConfigs: new Map<string, unknown>(),
  threads: [] as ReadonlyArray<Thread>,
  nowMinute: "",
}));
// Kept alive: a value set before the page mounts must survive until it reads it.
const searchAtom = Atom.make<NotesSearch>(NO_SEARCH).pipe(Atom.keepAlive);
const answers = Atom.make<ReadonlyArray<readonly [EnvironmentId, IssueListResult]>>([]).pipe(
  Atom.keepAlive,
);
const canWrite = Atom.make(true);

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
  useSearch: (() => useAtomValue(searchAtom)) as never,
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
        environmentId: "env-notes",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux", arch: "x64" }, capabilities: { issues: true } },
          settings: { mcpGatewayEnabled: false },
        },
      },
    ],
  })) as never,
  useIssuesSupported: () => state.issuesSupported,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: (() => state.serverConfigs) as never,
  useQuietThreadShells: (() => state.threads) as never,
}));
vi.mock(import("~/hooks/useNowMinute"), () => ({
  useNowMinute: () => state.nowMinute,
}));
vi.mock(import("~/components/issue/NoteCaptureDialog"), async (original) => ({
  ...(await original()),
  openNoteCapture: state.openCapture as never,
}));
// Stands in for the server: a listing with a query answers only the notes whose title has it.
vi.mock(import("~/state/issues"), async (original) => {
  const { issueEnvironment, ...actual } = await original();
  return {
    ...actual,
    issueEnvironment: {
      ...issueEnvironment,
      create: { ...issueEnvironment.create, permissionAtom: () => canWrite },
      setState: { ...issueEnvironment.setState, permissionAtom: () => canWrite },
    },
    useIssueList: (targets) => {
      state.targets = targets;
      const all = useAtomValue(answers);
      const query = targets[0]?.input.query?.toLowerCase();
      return {
        answers:
          query === undefined
            ? all
            : all.map(([id, answer]) => [
                id,
                {
                  ...answer,
                  entries: answer.entries.filter((entry) =>
                    entry.title.toLowerCase().includes(query),
                  ),
                },
              ]),
        readAnswers: () => state.registry.get(answers),
        isPending: state.listPending,
        error: state.listError,
        refresh: state.refresh,
        reload: () => {},
        retry: state.retry,
      };
    },
  };
});

vi.mock(import("./NoteEditorPane"), () => ({
  NoteEditorPane: ((props: { noteKey: string; onClose: () => void }) => (
    <>
      <article>{props.noteKey}</article>
      <button type="button" onClick={props.onClose}>
        Back to notes
      </button>
    </>
  )) as never,
}));

import { openCommandPalette } from "~/commandPaletteBus";
import { CommandPalette } from "~/components/CommandPalette";
import { NotesPage } from "./NotesPage";

async function setup(search: Partial<NotesSearch> = {}) {
  state.navigate.mockReset();
  state.navigate.mockImplementation((options: { search?: NotesSearch }) => {
    if (options.search) state.registry.set(searchAtom, options.search);
  });
  state.listPending = false;
  state.listError = null;
  state.issuesSupported = true;
  state.retry.mockReset();
  state.refresh.mockReset();
  state.openCapture.mockReset();
  state.targets = [];
  state.serverConfigs = new Map();
  state.threads = [];
  state.nowMinute = NOW.toISOString().slice(0, 16);
  const registry = AtomRegistry.make();
  state.registry = registry;
  registry.set(searchAtom, { ...NO_SEARCH, ...search });
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  // The note pane sits beside the list from the `md` breakpoint up.
  await page.viewport(1280, 800);
  return {
    registry,
    show: (list: IssueListResult) => registry.set(answers, [[environmentId, list]]),
    ui: () => (
      <RegistryContext value={registry}>
        <NotesPage />
      </RegistryContext>
    ),
    render: () =>
      render(
        <RegistryContext value={registry}>
          <NotesPage />
        </RegistryContext>,
      ),
    async [Symbol.asyncDispose]() {
      registry.dispose();
      await page.viewport(viewport.width, viewport.height);
    },
  };
}

function note(
  key: string,
  title: string,
  createdAt: Date,
  extra: {
    readonly repository?: string;
    readonly closed?: boolean;
    readonly inProgress?: boolean;
    readonly attachmentCount?: number;
  } = {},
): IssueListResult["entries"][number] {
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    title,
    url: `file:///notes/${key}.md`,
    projectId,
    projectTitle: "rucode",
    state: extra.closed
      ? { category: "closed", name: "Done" }
      : extra.inProgress
        ? { category: "open", name: "In progress" }
        : { category: "open", name: "Open" },
    createdAt: createdAt.toISOString(),
    updatedAt: createdAt.toISOString(),
    closedAt: null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...(extra.repository === undefined ? {} : { repository: extra.repository }),
    ...(extra.attachmentCount === undefined ? {} : { attachmentCount: extra.attachmentCount }),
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

const at = (day: number, month: number, hour: number) => new Date(2026, month, day, hour, 0);
const shipRelease = note("2026-12-01-ship", "Ship the release notes", at(1, 11, 9), {
  repository: "mayberuk/rucode",
});
const callBank = note("2026-12-01-bank", "Call the bank", at(1, 11, 10));
const flakyTest = note("2026-12-01-flaky", "Fix the flaky login test", at(1, 11, 11), {
  repository: "acme/widgets",
  inProgress: true,
});
const doneToday = note("2026-12-01-done", "Rename the build job", at(1, 11, 12), {
  repository: "acme/widgets",
  closed: true,
});
const roadmap = note("2026-11-30-roadmap", "Draft the roadmap", at(30, 10, 10), {
  repository: "mayberuk/rucode",
});
const oldIdea = note("2026-11-27-idea", "Try a darker sidebar", at(27, 10, 10));

const rowFor = (title: string) => page.getByRole("button", { name: new RegExp(`^${title}`) });
const sectionLabels = (container: HTMLElement) =>
  [...container.querySelectorAll("section")].map((section) => section.getAttribute("aria-label"));
const groupLabels = (section: Element) =>
  [...section.querySelectorAll('[role="group"]')].map((group) => group.getAttribute("aria-label"));

describe("NotesPage list", () => {
  it("groups notes by day, newest first, then by repository with the unnamed last", async () => {
    await using notes = await setup();
    // Newest first, as the server lists them.
    notes.show(notesPage([doneToday, flakyTest, callBank, shipRelease, roadmap, oldIdea]));
    await using screen = await notes.render();

    await expect.element(screen.getByText("Ship the release notes")).toBeVisible();
    const labels = sectionLabels(screen.container);
    expect(labels.slice(0, 2)).toEqual(["Today", "Yesterday"]);
    expect(labels[2]).toMatch(/Nov 27/);
    expect(labels).toHaveLength(3);

    const [today, yesterday, earlier] = [...screen.container.querySelectorAll("section")];
    expect(groupLabels(today!)).toEqual(["acme/widgets", "mayberuk/rucode", "No repository"]);
    expect(groupLabels(yesterday!)).toEqual(["mayberuk/rucode"]);
    expect(groupLabels(earlier!)).toEqual(["No repository"]);

    const widgets = screen.getByRole("group", { name: "acme/widgets" });
    await expect.element(widgets.getByText("Fix the flaky login test")).toBeVisible();
    expect(widgets.getByText("Rename the build job").query()).toBeNull();
    expect(today!.querySelector('[role="group"] h3')?.textContent).toMatch(/acme\/widgets\s*1$/);
    expect(today!.querySelector("button[aria-expanded]")?.getAttribute("aria-label")).toBe(
      "Done · 1",
    );
    expect(yesterday!.querySelector("button[aria-expanded]")).toBeNull();
  });

  it("orders a repository's notes oldest first and draws open apart from in progress", async () => {
    await using notes = await setup();
    const later = note("2026-12-01-later", "Write the changelog", at(1, 11, 14), {
      repository: "mayberuk/rucode",
    });
    notes.show(notesPage([later, shipRelease, flakyTest]));
    await using screen = await notes.render();

    const group = screen.getByRole("group", { name: "mayberuk/rucode" });
    await expect.element(group.getByText("Write the changelog")).toBeVisible();
    const titles = group
      .getByRole("button", { name: /^(Ship the release notes|Write the changelog)$/ })
      .elements()
      .map((row) => row.textContent);
    expect(titles).toEqual(["Ship the release notes", "Write the changelog"]);
    await expect
      .element(
        screen
          .getByRole("button", { name: "Mark done: Ship the release notes" })
          .getByRole("img", { name: "Open" }),
      )
      .toBeInTheDocument();
    await expect
      .element(
        screen
          .getByRole("button", { name: "Mark done: Fix the flaky login test" })
          .getByRole("img", { name: "In progress" }),
      )
      .toBeInTheDocument();
  });

  it("draws open, in progress and done with three different glyphs", async () => {
    await using notes = await setup();
    notes.show(notesPage([doneToday, flakyTest, shipRelease]));
    await using screen = await notes.render();

    const glyphOf = (name: string) =>
      [...screen.getByRole("img", { name }).element().classList].filter((token) =>
        token.startsWith("lucide-"),
      );
    await screen.getByRole("button", { name: "Done · 1" }).click();
    await expect.element(screen.getByRole("img", { name: "Done" })).toBeInTheDocument();
    expect(glyphOf("Open")).toEqual(["lucide-circle"]);
    expect(glyphOf("In progress")).toEqual(["lucide-circle-dot"]);
    expect(glyphOf("Done")).toEqual(["lucide-circle-check"]);
  });

  it("shows the image count and the most recent open thread a note is linked to", async () => {
    await using notes = await setup();
    const withFiles = note("2026-12-01-files", "Sketch the settings layout", at(1, 11, 9), {
      attachmentCount: 2,
    });
    const plain = note("2026-12-01-plain", "Water the plants", at(1, 11, 10), {
      attachmentCount: 0,
    });
    const link = {
      tracker: IssueTrackerKind.make("notes"),
      host: "notes",
      scope: "notes",
      key: withFiles.key,
      projectId,
      url: withFiles.url,
      source: "manual" as const,
      linkedAt: "2026-12-01T09:30:00.000Z",
      displayKey: withFiles.key,
      title: withFiles.title,
    };
    const thread = (id: string, title: string, updatedAt: string, archivedAt: string | null) =>
      makeThreadFixture({
        environmentId,
        projectId,
        id: ThreadId.make(id),
        title,
        updatedAt,
        archivedAt,
        issues: [link],
      });
    state.threads = [
      thread("older", "Sketch first pass", "2026-12-01T09:40:00.000Z", null),
      thread("latest", "Settings layout pass", "2026-12-01T10:40:00.000Z", null),
      thread(
        "archived",
        "Archived attempt",
        "2026-12-01T11:40:00.000Z",
        "2026-12-01T12:00:00.000Z",
      ),
    ];
    notes.show(notesPage([plain, withFiles]));
    await using screen = await notes.render();

    const row = rowFor("Sketch the settings layout");
    await expect.element(row).toBeVisible();
    expect(row.element().textContent).toContain("2 images");
    expect(row.element().textContent).toContain("In thread: Settings layout pass");
    expect(row.element().querySelectorAll('[data-slot="note-row-meta"]')).toHaveLength(1);
    const plainRow = rowFor("Water the plants").element();
    expect(plainRow.textContent).toBe("Water the plants");
    expect(plainRow.querySelector('[data-slot="note-row-meta"]')).toBeNull();
    expect(screen.container.textContent).not.toContain("Archived attempt");
  });

  it("lists a note titled by its generated id as Untitled note, never the id", async () => {
    const generated = "2026-12-01-ab12cd34";
    await using notes = await setup();
    notes.show(notesPage([note(generated, generated, at(1, 11, 9))]));
    await using screen = await notes.render();

    await expect.element(rowFor("Untitled note")).toBeVisible();
    expect(screen.container.textContent).not.toContain(generated);
    await expect
      .element(page.getByRole("checkbox", { name: "Select Untitled note" }))
      .toBeInTheDocument();
  });

  it("puts a clicked note in the URL and marks its row selected", async () => {
    await using notes = await setup({ q: "the" });
    notes.show(notesPage([callBank, shipRelease]));
    await using screen = await notes.render();

    await act(() => (rowFor("Call the bank").element() as HTMLElement).click());

    expect(state.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/notes",
      search: { q: "the", environmentId, projectId, key: callBank.key },
      replace: true,
    });
    await expect.element(rowFor("Call the bank")).toHaveAttribute("aria-current", "true");
    expect(rowFor("Ship the release notes").element().getAttribute("aria-current")).toBeNull();
    await expect.element(screen.getByRole("article")).toHaveTextContent(callBank.key);
  });

  it("selects the note the URL names when the page opens", async () => {
    await using notes = await setup({ environmentId, projectId, key: shipRelease.key });
    notes.show(notesPage([callBank, shipRelease]));
    await using screen = await notes.render();

    await expect.element(rowFor("Ship the release notes")).toHaveAttribute("aria-current", "true");
    expect(rowFor("Call the bank").element().getAttribute("aria-current")).toBeNull();
    await expect.element(screen.getByRole("article")).toHaveTextContent(shipRelease.key);
  });

  it("leaves the list where it is when a clicked row is already fully visible", async () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      note(
        `2026-12-01-note${String(index).padStart(4, "0")}`,
        `Filler note ${index}`,
        new Date(NOW.getTime() - index * 60_000),
      ),
    );
    await using notes = await setup();
    notes.show(notesPage(many));
    await using _screen = await notes.render();

    const scroller = document.scrollingElement!;
    scroller.scrollTop = 200;
    const scrollTop = scroller.scrollTop;
    expect(scrollTop).toBeGreaterThan(0);
    const nearTop = [...document.querySelectorAll<HTMLElement>("[data-note-row]")].find(
      (row) => row.getBoundingClientRect().top >= 8,
    )!;

    const button = [...nearTop.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.startsWith("Filler note"),
    )!;
    await act(() => button.click());
    await vi.waitFor(() => expect(button.getAttribute("aria-current")).toBe("true"));

    expect(scroller.scrollTop).toBe(scrollTop);
  });

  it("hands a named note the list does not show to the pane, which says it is gone", async () => {
    await using notes = await setup({ environmentId, projectId, key: "2026-12-01-gone" });
    notes.show(notesPage([callBank]));
    await using screen = await notes.render();

    await expect.element(screen.getByRole("article")).toHaveTextContent("2026-12-01-gone");
    expect(screen.getByText("Select a note").query()).toBeNull();
    expect(rowFor("Call the bank").element().getAttribute("aria-current")).toBeNull();

    await act(() =>
      (screen.getByRole("button", { name: "Back to notes" }).element() as HTMLElement).click(),
    );
    expect(state.navigate).toHaveBeenLastCalledWith({
      to: "/notes",
      search: { q: undefined, environmentId: undefined, projectId: undefined, key: undefined },
      replace: true,
    });
  });

  it("asks to select a note while none is named, with the New note action", async () => {
    await using notes = await setup();
    notes.show(notesPage([callBank]));
    await using screen = await notes.render();

    await expect.element(screen.getByText("Select a note")).toBeVisible();
    expect(screen.getByRole("article").query()).toBeNull();

    await act(() =>
      (screen.getByRole("button", { name: "New note" }).nth(1).element() as HTMLElement).click(),
    );
    expect(state.openCapture).toHaveBeenCalledOnce();
  });

  it("lists every note of each environment, newest created, with the search as the query", async () => {
    await using notes = await setup({ q: "release" });
    notes.show(notesPage([shipRelease]));
    await using _screen = await notes.render();

    expect(state.targets).toEqual([
      {
        environmentId,
        input: { state: "all", host: "notes", sort: "created", limit: 200, query: "release" },
      },
    ]);
  });

  it("sends no query while the search is empty", async () => {
    await using notes = await setup();
    notes.show(notesPage([shipRelease]));
    await using _screen = await notes.render();

    expect(state.targets.map((target) => target.input)).toEqual([
      { state: "all", host: "notes", sort: "created", limit: 200 },
    ]);
  });

  it("carries the note on a drag from its row", async () => {
    await using notes = await setup();
    notes.show(notesPage([callBank]));
    await using _screen = await notes.render();
    const dataTransfer = new DataTransfer();

    await act(() => {
      rowFor("Call the bank")
        .element()
        .dispatchEvent(new DragEvent("dragstart", { dataTransfer, bubbles: true }));
    });

    expect(JSON.parse(dataTransfer.getData(NOTE_DRAG_MIME))).toMatchObject({
      environmentId,
      projectId,
      tracker: "notes",
      host: "notes",
      scope: "notes",
      key: callBank.key,
      title: "Call the bank",
    });
  });

  it("opens the quick note from the header", async () => {
    await using notes = await setup();
    notes.show(notesPage([callBank]));
    await using screen = await notes.render();

    await act(() =>
      (screen.getByRole("button", { name: "New note" }).nth(0).element() as HTMLElement).click(),
    );
    expect(state.openCapture).toHaveBeenCalledOnce();
  });
});

describe("NotesPage states", () => {
  it("shows skeleton rows while loading, then the grouped notes", async () => {
    await using notes = await setup();
    state.listPending = true;
    await using screen = await notes.render();

    await expect.element(screen.getByRole("status", { name: "Loading notes" })).toBeInTheDocument();
    expect(screen.getByText("Call the bank").query()).toBeNull();

    state.listPending = false;
    await act(() => notes.show(notesPage([callBank])));

    await expect.element(screen.getByText("Call the bank")).toBeVisible();
    await expect.element(screen.getByRole("region", { name: "Today" })).toBeVisible();
    expect(screen.getByRole("status").query()).toBeNull();
  });

  it("keeps the listed notes through a refresh, and offers Retry when it fails", async () => {
    await using notes = await setup();
    notes.show(notesPage([callBank]));
    await using screen = await notes.render();
    await expect.element(screen.getByText("Call the bank")).toBeVisible();

    state.listPending = true;
    await screen.rerender(notes.ui());
    await expect.element(screen.getByText("Call the bank")).toBeVisible();
    expect(screen.getByRole("status").query()).toBeNull();

    state.listPending = false;
    state.listError = "The server did not answer.";
    await screen.rerender(notes.ui());
    const notice = screen.getByRole("alert");
    await expect.element(notice).toBeVisible();
    expect(notice.element().textContent).toContain("The server did not answer.");
    await expect.element(screen.getByText("Call the bank")).toBeVisible();
    await act(() =>
      (notice.getByRole("button", { name: "Retry" }).element() as HTMLElement).click(),
    );
    expect(state.retry).toHaveBeenCalledOnce();
  });

  it("names the empty folder and offers New note and a way to Settings", async () => {
    await using notes = await setup();
    state.serverConfigs = new Map([
      [environmentId, { settings: { notesDirectory: "/home/someone/my notes" } }],
    ]);
    notes.show(notesPage([]));
    await using screen = await notes.render();

    await expect.element(screen.getByText("No notes yet")).toBeVisible();
    await expect.element(screen.getByText("/home/someone/my notes", { exact: true })).toBeVisible();
    await act(() =>
      (
        screen
          .getByRole("button", { name: "New note", exact: true })
          .nth(1)
          .element() as HTMLElement
      ).click(),
    );
    expect(state.openCapture).toHaveBeenCalledOnce();
    await act(() =>
      (screen.getByRole("button", { name: "Change in Settings" }).element() as HTMLElement).click(),
    );
    expect(state.navigate).toHaveBeenCalledWith({ to: "/settings/source-control" });
  });

  it("says no notes match a search, and Clear search brings the whole list back", async () => {
    await using notes = await setup({ q: "zebra" });
    notes.show(notesPage([callBank, shipRelease]));
    await using screen = await notes.render();

    await expect.element(screen.getByText("No notes match “zebra”")).toBeVisible();
    expect(screen.getByText("No notes yet").query()).toBeNull();
    await act(() =>
      (screen.getByRole("button", { name: "Clear search" }).element() as HTMLElement).click(),
    );

    expect(state.navigate).toHaveBeenCalledWith({
      to: "/notes",
      search: { ...NO_SEARCH, q: undefined },
      replace: true,
    });
    await expect.element(screen.getByText("Call the bank")).toBeVisible();
    await expect.element(screen.getByText("Ship the release notes")).toBeVisible();
  });

  it("shows an unreadable folder's error with its path, a Retry that reloads, and a way to Settings", async () => {
    await using notes = await setup();
    state.serverConfigs = new Map([
      [environmentId, { settings: { notesDirectory: "/home/someone/my notes" } }],
    ]);
    notes.show(
      notesPage(
        [],
        [
          {
            projectId,
            projectTitle: "rucode",
            message: "EACCES: permission denied, scandir '/home/someone/my notes'",
          },
        ],
      ),
    );
    await using screen = await notes.render();

    await expect.element(screen.getByText(/EACCES: permission denied/)).toBeVisible();
    await expect.element(screen.getByText("/home/someone/my notes", { exact: true })).toBeVisible();
    expect(screen.getByText("No notes yet").query()).toBeNull();
    await act(() =>
      (screen.getByRole("button", { name: "Retry" }).element() as HTMLElement).click(),
    );
    expect(state.refresh).toHaveBeenCalledOnce();
    await act(() =>
      (screen.getByRole("button", { name: "Change in Settings" }).element() as HTMLElement).click(),
    );
    expect(state.navigate).toHaveBeenCalledWith({ to: "/settings/source-control" });
  });

  it("shows a listing that failed before any answer with a Retry", async () => {
    await using notes = await setup();
    state.listError = "Connection lost";
    await using screen = await notes.render();

    await expect.element(screen.getByText("Connection lost")).toBeVisible();
    await act(() =>
      (screen.getByRole("button", { name: "Retry" }).element() as HTMLElement).click(),
    );
    expect(state.retry).toHaveBeenCalledOnce();
  });

  it("says notes need a connected environment when none supports issues", async () => {
    await using notes = await setup();
    state.issuesSupported = false;
    notes.show(notesPage([callBank]));
    await using screen = await notes.render();

    await expect.element(screen.getByText(/Notes need a connected environment/)).toBeVisible();
    expect(screen.getByText("Call the bank").query()).toBeNull();
    expect(screen.getByRole("searchbox").query()).toBeNull();
    expect(state.targets).toEqual([]);
  });
});

describe("Open notes in the command palette", () => {
  it("opens /notes with nothing selected and no search", async () => {
    await using notes = await setup();
    await using _screen = await render(
      <RegistryContext value={notes.registry}>
        <CommandPalette>{null}</CommandPalette>
      </RegistryContext>,
    );

    openCommandPalette({ query: "open notes" });
    await page.getByRole("option", { name: "Open notes", exact: true }).click();

    await vi.waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith({ to: "/notes", search: NO_SEARCH }),
    );
  });
});

describe("NotesPage selection from the address bar", () => {
  it("marks the row of a note named by a link from another project, and scrolls it into view", async () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      note(
        `2026-12-01-note${String(index).padStart(4, "0")}`,
        `Filler note ${index}`,
        new Date(NOW.getTime() - index * 60_000),
      ),
    );
    const target = many[30]!;
    await using notes = await setup({
      environmentId,
      projectId: ProjectId.make("another-project"),
      key: target.key,
    });
    notes.show(notesPage(many));
    await using _screen = await notes.render();

    const row = rowFor("Filler note 30");
    await expect.element(row).toHaveAttribute("aria-current", "true");
    const list = row.element().closest(".overflow-y-auto")!;
    const margin = 8;
    await vi.waitFor(() => {
      const rowRect = row.element().closest("li")!.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      const visibleTop = Math.max(listRect.top, 0);
      const visibleBottom = Math.min(listRect.bottom, window.innerHeight);
      expect(rowRect.top).toBeGreaterThanOrEqual(visibleTop + margin);
      expect(rowRect.bottom).toBeLessThanOrEqual(visibleBottom - margin);
    });
  });
});
