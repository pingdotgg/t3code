import {
  EnvironmentId,
  ProjectId,
  type IssueState,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  addComposerDraftNoteContexts,
  type DraftId,
  useComposerDraftStore,
} from "~/composerDraftStore";
import type { NoteChipRef } from "~/lib/noteContext";

import {
  EMPTY_NOTE_SELECTION,
  canStartNoteThread,
  groupNotesByRepository,
  isNoteSelected,
  noteChipRefFromEntry,
  noteEmptyReason,
  noteStateChoices,
  selectedNotes,
  settleWithin,
  startThreadWithNotes,
  toggleNoteSelection,
} from "./noteSelection.logic";

const note = (key: string, title = key): NoteChipRef => ({
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("project-1"),
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key,
  title,
});

const a = note("2026-12-01-aaaaaaaa", "Alpha");
const b = note("2026-12-02-bbbbbbbb", "Beta");
const c = note("2026-12-03-cccccccc", "Gamma");
const listOrder = [a, b, c];

const projectRef = { environmentId: EnvironmentId.make("local"), projectId: ProjectId.make("p") };

afterEach(() => {
  vi.useRealTimers();
});

describe("note selection", () => {
  it("lists the selected notes in list order whatever order they were ticked in", () => {
    let selection = toggleNoteSelection(EMPTY_NOTE_SELECTION, "list", c);
    selection = toggleNoteSelection(selection, "list", a);
    selection = toggleNoteSelection(selection, "list", b);

    expect(selectedNotes(selection, "list", listOrder).map((n) => n.key)).toEqual([
      a.key,
      b.key,
      c.key,
    ]);
  });

  it("follows a reordered list rather than the order of the ticks", () => {
    let selection = toggleNoteSelection(EMPTY_NOTE_SELECTION, "list", a);
    selection = toggleNoteSelection(selection, "list", c);

    expect(selectedNotes(selection, "list", [c, b, a]).map((n) => n.key)).toEqual([c.key, a.key]);
  });

  it("unticks a note that is ticked again", () => {
    let selection = toggleNoteSelection(EMPTY_NOTE_SELECTION, "list", a);
    selection = toggleNoteSelection(selection, "list", b);
    selection = toggleNoteSelection(selection, "list", a);

    expect(selectedNotes(selection, "list", listOrder).map((n) => n.key)).toEqual([b.key]);
    expect(isNoteSelected(selection, "list", a)).toBe(false);
    expect(isNoteSelected(selection, "list", b)).toBe(true);
  });

  it("reads as empty once the filters have changed", () => {
    const selection = toggleNoteSelection(EMPTY_NOTE_SELECTION, "open", a);

    expect(selectedNotes(selection, "closed", listOrder)).toEqual([]);
    expect(isNoteSelected(selection, "closed", a)).toBe(false);
  });

  it("starts over rather than carrying earlier ticks into a changed list", () => {
    let selection = toggleNoteSelection(EMPTY_NOTE_SELECTION, "open", a);
    selection = toggleNoteSelection(selection, "closed", b);

    expect(selectedNotes(selection, "closed", listOrder).map((n) => n.key)).toEqual([b.key]);
    expect(selectedNotes(selection, "open", listOrder)).toEqual([]);
  });

  it("leaves out a ticked note the list no longer holds", () => {
    const selection = toggleNoteSelection(
      toggleNoteSelection(EMPTY_NOTE_SELECTION, "list", a),
      "list",
      b,
    );

    expect(selectedNotes(selection, "list", [b, c]).map((n) => n.key)).toEqual([b.key]);
  });

  it("tells the same key apart across environments", () => {
    const elsewhere: NoteChipRef = { ...a, environmentId: EnvironmentId.make("vps") };
    const selection = toggleNoteSelection(EMPTY_NOTE_SELECTION, "list", a);

    expect(isNoteSelected(selection, "list", elsewhere)).toBe(false);
  });

  it("disables the start action with nothing selected and enables it with one", () => {
    expect(canStartNoteThread([])).toBe(false);
    expect(canStartNoteThread([a])).toBe(true);
  });
});

describe("noteChipRefFromEntry", () => {
  const entry = {
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("project-1"),
    host: "notes",
    scope: "notes",
    key: "2026-12-01-aaaaaaaa",
    title: "Alpha",
  };

  it("names the note a notes row stands for", () => {
    expect(noteChipRefFromEntry({ ...entry, tracker: "notes" })).toEqual({
      ...entry,
      tracker: "notes",
    });
  });

  it("is null for a row of any other tracker", () => {
    expect(noteChipRefFromEntry({ ...entry, tracker: "github" })).toBeNull();
    expect(noteChipRefFromEntry({ ...entry, tracker: "Notes" })).toBeNull();
  });
});

describe("startThreadWithNotes", () => {
  const draftId = "draft-1" as DraftId;

  it("opens a draft in the project with one checklist line per note in list order, then attaches them", async () => {
    const newThread = vi.fn(async (_ref: ScopedProjectRef, _options: { prompt: string }) => ({
      draftId,
    }));
    const addNotes = vi.fn();

    const outcome = await startThreadWithNotes({
      notes: [a, b, c],
      projectRef,
      newThread,
      addNotes,
    });

    expect(outcome).toEqual({ status: "started" });
    expect(newThread).toHaveBeenCalledTimes(1);
    expect(newThread.mock.calls[0]![0]).toEqual(projectRef);
    const lines = newThread.mock.calls[0]![1].prompt.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.startsWith("- [ ] "))).toBe(true);
    expect(
      lines.map((line) => collectComposerContextReferences(line).map(({ label }) => label)),
    ).toEqual([["Alpha"], ["Beta"], ["Gamma"]]);
    expect(addNotes).toHaveBeenCalledWith(draftId, [a, b, c]);
  });

  it("leaves a draft with one chip and one checklist line per note, each chip placed once", async () => {
    const target = "draft-chips" as DraftId;
    const store = useComposerDraftStore.getState();
    const placed: string[] = [];
    store.setContextInsertionHandler(target, (references) => {
      placed.push(...references.map(({ label }) => label));
      return true;
    });

    const outcome = await startThreadWithNotes({
      notes: [a, b],
      projectRef,
      newThread: async (_ref, { prompt }) => {
        useComposerDraftStore.getState().setPrompt(target, prompt);
        return { draftId: target };
      },
      addNotes: (draftId, notes) => addComposerDraftNoteContexts(draftId, notes),
    });
    store.setContextInsertionHandler(target, null);

    expect(outcome).toEqual({ status: "started" });
    expect(placed).toEqual([]);
    const draft = useComposerDraftStore.getState().draftsByThreadKey[target];
    expect(draft?.noteContexts.map(({ key }) => key)).toEqual([a.key, b.key]);
    const lines = draft?.prompt.split("\n") ?? [];
    expect(lines).toHaveLength(2);
    expect(lines.map((line) => line.startsWith("- [ ] "))).toEqual([true, true]);
    expect(
      lines.map((line) => collectComposerContextReferences(line).map(({ label }) => label)),
    ).toEqual([["Alpha"], ["Beta"]]);
  });

  it("attaches nothing and reports a failure when the draft cannot be opened", async () => {
    const addNotes = vi.fn();

    const outcome = await startThreadWithNotes({
      notes: [a],
      projectRef,
      newThread: async () => null,
      addNotes,
    });

    expect(outcome.status).toBe("failed");
    expect(addNotes).not.toHaveBeenCalled();
  });

  it("reports the error a failing open raises", async () => {
    const boom = new Error("router gone");

    const outcome = await startThreadWithNotes({
      notes: [a],
      projectRef,
      newThread: async () => {
        throw boom;
      },
      addNotes: vi.fn(),
    });

    expect(outcome).toEqual({ status: "failed", error: boom });
  });

  it("times out when the draft is never answered, attaching nothing", async () => {
    vi.useFakeTimers();
    const addNotes = vi.fn();
    const pending = startThreadWithNotes({
      notes: [a],
      projectRef,
      newThread: () => new Promise(() => {}),
      addNotes,
      deadlineMs: 1_000,
    });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(await pending).toEqual({ status: "timed-out" });
    expect(addNotes).not.toHaveBeenCalled();
  });

  it("does not start with no project, opening nothing", async () => {
    const newThread = vi.fn();

    const outcome = await startThreadWithNotes({
      notes: [a],
      projectRef: null,
      newThread,
      addNotes: vi.fn(),
    });

    expect(outcome).toEqual({ status: "no-project" });
    expect(newThread).not.toHaveBeenCalled();
  });

  it("opens the draft on the notes' own environment when the default project is on another", async () => {
    const work = EnvironmentId.make("work");
    const onWork = { ...a, environmentId: work, projectId: ProjectId.make("work-project") };
    const newThread = vi.fn(async (_ref: ScopedProjectRef, _options: { prompt: string }) => ({
      draftId,
    }));

    const outcome = await startThreadWithNotes({
      notes: [onWork, { ...b, environmentId: work, projectId: ProjectId.make("work-project") }],
      projectRef,
      newThread,
      addNotes: vi.fn(),
    });

    expect(outcome).toEqual({ status: "started" });
    expect(newThread.mock.calls[0]![0]).toEqual({
      environmentId: work,
      projectId: ProjectId.make("work-project"),
    });
  });

  it("keeps the given project when it is on the notes' environment", async () => {
    const newThread = vi.fn(async (_ref: ScopedProjectRef, _options: { prompt: string }) => ({
      draftId,
    }));

    await startThreadWithNotes({ notes: [a], projectRef, newThread, addNotes: vi.fn() });

    expect(newThread.mock.calls[0]![0]).toEqual(projectRef);
  });

  it("refuses notes from more than one environment before opening a draft", async () => {
    const newThread = vi.fn();
    const addNotes = vi.fn();

    const outcome = await startThreadWithNotes({
      notes: [a, { ...b, environmentId: EnvironmentId.make("work") }],
      projectRef,
      newThread,
      addNotes,
    });

    expect(outcome).toEqual({ status: "mixed-environments" });
    expect(newThread).not.toHaveBeenCalled();
    expect(addNotes).not.toHaveBeenCalled();
  });

  it("does not start with no notes, opening nothing", async () => {
    const newThread = vi.fn();

    const outcome = await startThreadWithNotes({
      notes: [],
      projectRef,
      newThread,
      addNotes: vi.fn(),
    });

    expect(outcome).toEqual({ status: "no-notes" });
    expect(newThread).not.toHaveBeenCalled();
  });
});

describe("settleWithin", () => {
  it("passes an answer that arrives in time", async () => {
    expect(await settleWithin(async () => 7, 1_000)).toEqual({ status: "ok", value: 7 });
  });

  it("reports a rejection as a failure", async () => {
    const error = new Error("no");

    expect(
      await settleWithin(async () => {
        throw error;
      }, 1_000),
    ).toEqual({ status: "failed", error });
  });

  it("reports silence past the deadline as timed out, and not before it", async () => {
    vi.useFakeTimers();
    let settled = false;
    const result = settleWithin(() => new Promise<number>(() => {}), 1_000).then((value) => {
      settled = true;
      return value;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await result).toEqual({ status: "timed-out" });
  });
});

describe("noteStateChoices", () => {
  const open: IssueState = { category: "open", name: "Open" };
  const progress: IssueState = { category: "open", name: "In progress" };
  const done: IssueState = { category: "closed", name: "Done" };

  it("offers a done note's way back to Open as Reopen, and leaves In progress as it is", () => {
    expect(noteStateChoices([open, progress], done)).toEqual([
      { state: open, reopen: true },
      { state: progress, reopen: false },
    ]);
  });

  it("offers no Reopen on a note that is not done", () => {
    expect(noteStateChoices([progress, done], open)).toEqual([
      { state: progress, reopen: false },
      { state: done, reopen: false },
    ]);
  });

  it("reopens through the first open state when none is named Open", () => {
    expect(noteStateChoices([progress], done)).toEqual([{ state: progress, reopen: true }]);
  });
});

describe("groupNotesByRepository", () => {
  it("lists repositories by name with the notes that have none last, rows in their order", () => {
    const rows = [
      { key: "1", repository: "zed/app" },
      { key: "2" },
      { key: "3", repository: "acme/api" },
      { key: "4", repository: "zed/app" },
      { key: "5" },
    ];

    expect(
      groupNotesByRepository(rows).map((group) => [group.repository, group.rows.map((r) => r.key)]),
    ).toEqual([
      ["acme/api", ["3"]],
      ["zed/app", ["1", "4"]],
      [null, ["2", "5"]],
    ]);
  });

  it("has no group for notes with no repository when every note has one", () => {
    expect(groupNotesByRepository([{ key: "1", repository: "acme/api" }])).toHaveLength(1);
  });

  it("has no groups for no rows", () => {
    expect(groupNotesByRepository([])).toEqual([]);
  });
});

describe("noteEmptyReason", () => {
  const none = { query: "", status: "all", involvement: "all", labels: [], assignee: undefined };

  it("calls an unfiltered empty list an empty folder", () => {
    expect(noteEmptyReason({ ...none, status: "all" })).toBe("empty");
  });

  it("blames a search before any filter", () => {
    expect(noteEmptyReason({ ...none, query: "x", status: "open" })).toBe("search");
  });

  it.each([
    { status: "open" },
    { status: "closed" },
    { involvement: "assigned" },
    { labels: ["bug"] },
    { assignee: "me" },
  ] as const)("blames the filters when %j is set", (filter) => {
    expect(noteEmptyReason({ ...none, ...filter } as Parameters<typeof noteEmptyReason>[0])).toBe(
      "filtered",
    );
  });
});
