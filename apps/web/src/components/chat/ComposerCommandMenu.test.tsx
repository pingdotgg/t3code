import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { composerSuggestionOptionId } from "./ComposerCommandMenu";
import {
  composerNoteListInput,
  composerNoteSearchWord,
  matchComposerNoteItems,
} from "./useComposerMenuItems";

describe("composerSuggestionOptionId", () => {
  it("keeps whitespace, escape-like paths, and malformed UTF-16 distinct", () => {
    const paths = [
      "docs/my file.md",
      "docs/my_file.md",
      "docs/my%20file.md",
      "docs/my\tfile.md",
      "docs/\ud800.md",
      "docs/\ud801.md",
      "docs/\udc00.md",
      "docs/\ufffd.md",
      "docs/\\ud800.md",
      "docs/\ud83d\ude80.md",
    ];
    const ids = paths.map((path) => composerSuggestionOptionId("suggestions", `path:file:${path}`));

    expect(new Set(ids).size).toBe(paths.length);
    for (const id of ids) expect(id).not.toMatch(/\s|[\ud800-\udfff]/u);
    expect(composerSuggestionOptionId("other-composer", paths[0]!)).not.toBe(
      composerSuggestionOptionId("suggestions", paths[0]!),
    );
  });
});

const environmentId = EnvironmentId.make("environment-1");
const now = new Date("2026-01-02T18:00:00.000Z");

function noteEntry(
  key: string,
  title: string,
  overrides: Partial<
    Pick<IssueListEntry, "state" | "createdAt" | "updatedAt" | "repository" | "tracker">
  > = {},
): IssueListEntry {
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    title,
    url: `file:///notes/${key}.md`,
    author: null,
    state: { category: "open", name: "Open" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    repository: "acme/widgets",
    projectId: ProjectId.make("project-1"),
    projectTitle: "Project",
    ...overrides,
  };
}

const match = (entries: ReadonlyArray<IssueListEntry>, query: string, timeZone = "UTC") =>
  matchComposerNoteItems({ entries, environmentId, query, now, timeZone });

describe("matchComposerNoteItems", () => {
  it("offers a note whose title holds the typed words, in any case or order", () => {
    const items = match(
      [noteEntry("a", "Fix the Login bug"), noteEntry("b", "Write docs")],
      "  BUG login ",
    );

    expect(items.map((item) => item.label)).toEqual(["Fix the Login bug"]);
  });

  it("offers no notes when no title matches", () => {
    const entries = [noteEntry("a", "Fix the login bug")];

    expect(match(entries, "payments")).toEqual([]);
  });

  it.each(["", " \t "])("offers today's open notes oldest first for %j", (query) => {
    const entries = [
      noteEntry("new", "Sketch the onboarding copy", {
        createdAt: "2026-01-02T17:59:59.000Z",
        updatedAt: "2026-01-02T17:59:59.000Z",
      }),
      noteEntry("old", "Write the migration guide", {
        createdAt: "2026-01-01T23:59:59.999Z",
        updatedAt: "2026-01-02T10:00:00.000Z",
      }),
      noteEntry("done", "Fix the build log", {
        createdAt: "2026-01-02T15:00:00.000Z",
        state: { category: "closed", name: "Done" },
      }),
      noteEntry("early", "Tighten the release checklist", {
        createdAt: "2026-01-02T00:00:00.000Z",
        updatedAt: "2026-01-02T17:00:00.000Z",
        state: { category: "open", name: "In progress" },
      }),
      noteEntry("middle", "Review the staging config", {
        createdAt: "2026-01-02T10:00:00.000Z",
        updatedAt: "2026-01-02T18:00:00.000Z",
      }),
      noteEntry("tomorrow", "Check the staging status", {
        createdAt: "2026-01-03T00:00:00.000Z",
      }),
      noteEntry("issue", "Triage a ticket", {
        createdAt: "2026-01-02T12:00:00.000Z",
        tracker: IssueTrackerKind.make("github"),
      }),
    ];

    expect(match(entries, query).map((item) => item.label)).toEqual([
      "Tighten the release checklist",
      "Review the staging config",
      "Sketch the onboarding copy",
    ]);
  });

  it("uses the local day boundary rather than the UTC date", () => {
    const entries = [
      noteEntry("before", "Check staging", { createdAt: "2026-01-02T05:59:59.999Z" }),
      noteEntry("midnight", "Check production", { createdAt: "2026-01-02T06:00:00.000Z" }),
    ];
    expect(match(entries, "", "America/Chicago").map((item) => item.label)).toEqual([
      "Check production",
    ]);
  });

  it.each([0, 5, 6])("returns at most the five oldest notes today from %i entries", (count) => {
    const entries = Array.from({ length: count }, (_, index) =>
      noteEntry(`n${index}`, `Draft ${index}`, {
        createdAt: `2026-01-02T0${index}:00:00.000Z`,
      }),
    ).reverse();
    expect(match(entries, "").map((item) => item.label)).toEqual(
      count === 0 ? [] : ["Draft 0", "Draft 1", "Draft 2", "Draft 3", "Draft 4"],
    );
  });

  it("requires all typed words and keeps matching older and done notes", () => {
    const entries = [
      noteEntry("a", "Tighten the release checklist", {
        state: { category: "closed", name: "Done" },
      }),
      noteEntry("b", "Review the release calendar"),
      noteEntry("c", "Sketch the onboarding checklist"),
    ];

    expect(match(entries, "CHECKLIST release").map((item) => item.label)).toEqual([
      "Tighten the release checklist",
    ]);
    expect(match(entries, "release onboarding")).toEqual([]);
  });

  it("carries the chip a pick adds, from the note and the environment", () => {
    const [item] = match([noteEntry("2026-01-01-abcd1234", "Fix the login bug")], "login");

    expect(item).toMatchObject({
      type: "note",
      label: "Fix the login bug",
      note: {
        environmentId: "environment-1",
        projectId: "project-1",
        tracker: "notes",
        host: "notes",
        scope: "notes",
        key: "2026-01-01-abcd1234",
        title: "Fix the login bug",
      },
    });
  });

  it("describes a note by its state, and its repository when it has one", () => {
    const items = match(
      [
        noteEntry("a", "Task one", {
          state: { category: "open", name: "In progress" },
          repository: "acme/widgets",
        }),
        noteEntry("b", "Task two", {
          state: { category: "closed", name: "Done" },
          repository: undefined,
        }),
      ],
      "task",
    );

    expect(items.map((item) => item.description)).toEqual(["In progress · acme/widgets", "Done"]);
  });

  it("lists open and in-progress notes before done ones, newest update first within each", () => {
    const items = match(
      [
        noteEntry("done-new", "Task done new", {
          state: { category: "closed", name: "Done" },
          updatedAt: "2026-03-01T00:00:00.000Z",
        }),
        noteEntry("open-old", "Task open old", { updatedAt: "2026-01-01T00:00:00.000Z" }),
        noteEntry("open-new", "Task open new", {
          state: { category: "open", name: "In progress" },
          updatedAt: "2026-02-01T00:00:00.000Z",
        }),
        noteEntry("done-old", "Task done old", {
          state: { category: "closed", name: "Done" },
          updatedAt: "2026-01-15T00:00:00.000Z",
        }),
      ],
      "task",
    );

    expect(items.map((item) => item.label)).toEqual([
      "Task open new",
      "Task open old",
      "Task done new",
      "Task done old",
    ]);
  });

  it("offers at most five notes, keeping the best ranked", () => {
    const entries = Array.from({ length: 6 }, (_, index) =>
      noteEntry(`n${index}`, `Task ${index}`, {
        updatedAt: `2026-01-0${index + 1}T00:00:00.000Z`,
      }),
    );

    expect(match(entries, "task").map((item) => item.label)).toEqual([
      "Task 5",
      "Task 4",
      "Task 3",
      "Task 2",
      "Task 1",
    ]);
  });

  it("gives each note its own id, so two notes with one title stay apart", () => {
    const items = match([noteEntry("a", "Same"), noteEntry("b", "Same")], "same");

    expect(new Set(items.map((item) => item.id)).size).toBe(2);
  });

  it("leaves out entries from any other tracker", () => {
    expect(
      match([noteEntry("a", "Fix login", { tracker: IssueTrackerKind.make("github") })], "login"),
    ).toEqual([]);
  });
});

describe("finding a note past the server's first page", () => {
  const serve = (
    folder: ReadonlyArray<IssueListEntry>,
    input: { readonly limit?: number | undefined; readonly query?: string | undefined },
  ) =>
    folder
      .filter((entry) => entry.title.toLowerCase().includes(input.query?.toLowerCase() ?? ""))
      .toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, input.limit ?? 50);

  const folder = Array.from({ length: 350 }, (_, index) =>
    noteEntry(
      `note-${index}`,
      index === 259 ? "March invoice for Acme" : `Meeting notes ${index}`,
      {
        createdAt: new Date(Date.UTC(2026, 0, 1) + (350 - index) * 60_000).toISOString(),
      },
    ),
  );

  it("passes the typed word to the server, so the 260th note of 350 is among the answer", () => {
    const query = "invoice";
    const input = composerNoteListInput(ProjectId.make("project-1"), composerNoteSearchWord(query));

    expect(input).toEqual({
      state: "all",
      projectId: "project-1",
      host: "notes",
      limit: 200,
      sort: "created",
      query: "invoice",
    });
    expect(match(serve(folder, input), query).map((item) => item.label)).toEqual([
      "March invoice for Acme",
    ]);
    expect(match(serve(folder, { limit: 200 }), query)).toEqual([]);
  });

  it("asks for the first page by creation time without sending an empty query", () => {
    expect(composerNoteListInput(ProjectId.make("project-1"), "")).toEqual({
      state: "all",
      projectId: "project-1",
      host: "notes",
      limit: 200,
      sort: "created",
    });
  });

  it("asks for the longest typed word, which every note holding all the words also holds", () => {
    expect(composerNoteSearchWord("  inv  march ")).toBe("march");
    expect(composerNoteSearchWord("invoice")).toBe("invoice");
    expect(composerNoteSearchWord("   ")).toBe("");
  });
});
