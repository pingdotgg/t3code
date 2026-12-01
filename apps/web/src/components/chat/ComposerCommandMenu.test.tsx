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

function noteEntry(
  key: string,
  title: string,
  overrides: Partial<Pick<IssueListEntry, "state" | "updatedAt" | "repository" | "tracker">> = {},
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
    projectId: ProjectId.make("project-1"),
    projectTitle: "Project",
    ...overrides,
  };
}

const match = (entries: ReadonlyArray<IssueListEntry>, query: string) =>
  matchComposerNoteItems({ entries, environmentId, query });

describe("matchComposerNoteItems", () => {
  it("offers a note whose title holds the typed words, in any case or order", () => {
    const items = match(
      [noteEntry("a", "Fix the Login bug"), noteEntry("b", "Write docs")],
      "  BUG login ",
    );

    expect(items.map((item) => item.label)).toEqual(["Fix the Login bug"]);
  });

  it("offers no notes when no title matches, or when nothing is typed", () => {
    const entries = [noteEntry("a", "Fix the login bug")];

    expect(match(entries, "payments")).toEqual([]);
    expect(match(entries, "")).toEqual([]);
    expect(match(entries, "   ")).toEqual([]);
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
          repository: "owner/app",
        }),
        noteEntry("b", "Task two", { state: { category: "closed", name: "Done" } }),
      ],
      "task",
    );

    expect(items.map((item) => item.description)).toEqual(["In progress · owner/app", "Done"]);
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
  // The list contract: matches by title or body, newest update first, at most `limit` rows.
  const serve = (
    folder: ReadonlyArray<IssueListEntry>,
    input: { readonly limit?: number | undefined; readonly query?: string | undefined },
  ) =>
    folder
      .filter((entry) => entry.title.toLowerCase().includes(input.query?.toLowerCase() ?? ""))
      .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, input.limit ?? 50);

  const folder = Array.from({ length: 350 }, (_, index) =>
    noteEntry(
      `note-${index}`,
      index === 259 ? "March invoice for Acme" : `Meeting notes ${index}`,
      {
        updatedAt: new Date(Date.UTC(2026, 0, 1) + (350 - index) * 60_000).toISOString(),
      },
    ),
  );

  it("passes the typed word to the server, so the 260th note of 350 is among the answer", () => {
    const query = "invoice";
    const input = composerNoteListInput(ProjectId.make("project-1"), composerNoteSearchWord(query));

    expect(input).toMatchObject({ state: "all", host: "notes", limit: 200, query: "invoice" });
    expect(match(serve(folder, input), query).map((item) => item.label)).toEqual([
      "March invoice for Acme",
    ]);
    expect(match(serve(folder, { limit: 200 }), query)).toEqual([]);
  });

  it("asks for the longest typed word, which every note holding all the words also holds", () => {
    expect(composerNoteSearchWord("  inv  march ")).toBe("march");
    expect(composerNoteSearchWord("invoice")).toBe("invoice");
    expect(composerNoteSearchWord("   ")).toBe("");
  });
});
