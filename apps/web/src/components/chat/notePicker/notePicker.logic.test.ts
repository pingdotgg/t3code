import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueListEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { NoteChipRef } from "~/lib/noteContext";

import {
  notePickerAttachCount,
  notePickerSections,
  orderedPickerNotes,
  togglePickerNote,
} from "./notePicker.logic";

const now = new Date("2026-06-12T19:00:00.000Z");
const options = { now, timeZone: "UTC", query: "" };

function note(
  key: string,
  title: string,
  createdAt: string,
  repository?: string,
  state: IssueListEntry["state"] = { category: "open", name: "Open" },
): IssueListEntry {
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    title,
    url: `file:///notes/${key}.md`,
    projectId: ProjectId.make("widgets"),
    projectTitle: "Widgets",
    state,
    createdAt,
    updatedAt: createdAt,
    closedAt: state.category === "closed" ? createdAt : null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...(repository === undefined ? {} : { repository }),
  };
}

const midnight = note(
  "checklist",
  "Tighten the release checklist",
  "2026-06-12T00:00:00.000Z",
  "acme/widgets",
);
const afternoon = note(
  "release-copy",
  "Review the release copy",
  "2026-06-12T17:00:00.000Z",
  "acme/widgets",
);
const otherRepository = note(
  "onboarding",
  "Sketch the onboarding copy",
  "2026-06-12T01:00:00.000Z",
  "mayberuk/rucode",
);
const unnamed = note("flowers", "Order flowers", "2026-06-12T12:00:00.000Z");
const yesterday = note(
  "yesterday",
  "Update the meeting agenda",
  "2026-06-11T23:59:59.999Z",
  "mayberuk/rucode",
);
const yesterdayWidgets = note(
  "yesterday-widgets",
  "Review the budget",
  "2026-06-11T22:00:00.000Z",
  "acme/widgets",
);
const yesterdayUnnamed = note("lunch", "Book the lunch table", "2026-06-11T12:00:00.000Z");
const earlier = note("draft", "Draft the announcement", "2026-06-07T19:00:00.000Z", "acme/widgets");
const done = note("done", "Tighten release notes", "2026-06-12T06:00:00.000Z", "acme/done", {
  category: "closed",
  name: "Done",
});
const oldDone = note(
  "old-done",
  "Archive the meeting record",
  "2026-06-08T06:00:00.000Z",
  undefined,
  {
    category: "closed",
    name: "Done",
  },
);
const rows = [
  earlier,
  afternoon,
  yesterday,
  done,
  yesterdayUnnamed,
  unnamed,
  midnight,
  oldDone,
  yesterdayWidgets,
  otherRepository,
];

describe("notePickerSections", () => {
  it("orders today by repository and creation time, then flattens older days newest first", () => {
    expect(notePickerSections(rows, options)).toEqual([
      { kind: "today", repository: "acme/widgets", rows: [midnight, afternoon] },
      { kind: "today", repository: "mayberuk/rucode", rows: [otherRepository] },
      { kind: "today", repository: null, rows: [unnamed] },
      {
        kind: "earlier",
        repository: null,
        rows: [yesterdayWidgets, yesterday, yesterdayUnnamed, earlier],
      },
    ]);
  });

  it("uses the supplied timezone at midnight", () => {
    expect(
      notePickerSections([midnight, afternoon, yesterday], {
        ...options,
        timeZone: "America/Chicago",
      }),
    ).toEqual([
      { kind: "today", repository: "acme/widgets", rows: [afternoon] },
      { kind: "earlier", repository: null, rows: [midnight, yesterday] },
    ]);
  });

  it("places today first even when a future-dated note is present", () => {
    const tomorrow = note("tomorrow", "Sketch the poster", "2026-06-13T00:00:00.000Z");
    expect(notePickerSections([yesterday, tomorrow, midnight], options)).toEqual([
      { kind: "today", repository: "acme/widgets", rows: [midnight] },
      { kind: "earlier", repository: null, rows: [tomorrow, yesterday] },
    ]);
  });

  it.each(["release tighten", "  TIGHTEN   ReLeAsE\t"])(
    "matches every title word in %j despite order, case and spacing",
    (query) => {
      expect(notePickerSections(rows, { ...options, query })).toEqual([
        { kind: "today", repository: "acme/widgets", rows: [midnight] },
      ]);
    },
  );

  it("finds an older title without creating empty today groups", () => {
    expect(notePickerSections(rows, { ...options, query: "announcement draft" })).toEqual([
      { kind: "earlier", repository: null, rows: [earlier] },
    ]);
  });

  it("treats a whitespace-only query as empty", () => {
    expect(notePickerSections([midnight], { ...options, query: " \t " })).toEqual([
      { kind: "today", repository: "acme/widgets", rows: [midnight] },
    ]);
  });

  it.each([
    ["empty rows", [], ""],
    ["only done notes", [done, oldDone], ""],
    ["no matching title", rows, "release absent"],
    ["a word present only in a repository", [midnight], "widgets"],
  ] as const)("omits sections for %s", (_case, entries, query) => {
    expect(notePickerSections(entries, { ...options, query })).toEqual([]);
  });
});

const checklistRef: NoteChipRef = {
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("widgets"),
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key: "checklist",
  title: "Tighten the release checklist",
};
const onboardingRef: NoteChipRef = {
  ...checklistRef,
  key: "onboarding",
  title: "Sketch the onboarding copy",
};
const available = new Map([
  ["checklist", checklistRef],
  ["onboarding", onboardingRef],
]);

describe("picker selection", () => {
  it("adds by id and resolves in the order selected even when the list has a different order", () => {
    const initial = new Set<string>();
    const first = togglePickerNote(initial, "onboarding");
    const second = togglePickerNote(first, "checklist");

    expect([...initial]).toEqual([]);
    expect([...first]).toEqual(["onboarding"]);
    expect(orderedPickerNotes(second, available)).toEqual([onboardingRef, checklistRef]);
  });

  it("removes a second toggle and appends a reselected item at the end", () => {
    const selected = new Set(["onboarding", "checklist"]);
    const removed = togglePickerNote(selected, "onboarding");

    expect(orderedPickerNotes(removed, available)).toEqual([checklistRef]);
    expect(orderedPickerNotes(togglePickerNote(removed, "onboarding"), available)).toEqual([
      checklistRef,
      onboardingRef,
    ]);
  });

  it("skips selected ids that have disappeared and resolves the current note refs", () => {
    const renamed = { ...checklistRef, title: "Tighten the checklist" };
    expect(
      orderedPickerNotes(new Set(["gone", "checklist"]), new Map([["checklist", renamed]])),
    ).toEqual([renamed]);
  });

  it.each([
    ["neither selection nor highlight", [], undefined, 0],
    ["one highlighted note", [], checklistRef, 1],
    ["a selection and a different highlight", [onboardingRef], checklistRef, 1],
    ["two selected notes without any highlight", [onboardingRef, checklistRef], undefined, 2],
  ] as const)("counts %s", (_case, selection, highlighted, count) => {
    expect(notePickerAttachCount(selection, highlighted)).toBe(count);
  });
});
