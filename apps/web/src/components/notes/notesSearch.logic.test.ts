import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { NoteChipRef } from "~/lib/noteContext";

import { isSelectedNote, noteLinkOptions, notesSearchFromUrl } from "./notesSearch.logic";

const note: NoteChipRef = {
  environmentId: EnvironmentId.make("laptop"),
  projectId: ProjectId.make("widgets"),
  key: "42",
  tracker: "notes",
  host: "notes",
  scope: "notes",
  title: "Check the widget preview",
};

const noSearch = {
  q: undefined,
  environmentId: undefined,
  projectId: undefined,
  key: undefined,
};

describe("notesSearchFromUrl", () => {
  it("supplies all four own keys even when the URL has no params", () => {
    expect(notesSearchFromUrl({})).toStrictEqual(noSearch);
  });

  it.each([
    { label: "empty strings", value: "" },
    { label: "whitespace", value: " \t\n " },
    { label: "null", value: null },
    { label: "booleans", value: true },
    { label: "arrays", value: ["widgets"] },
    { label: "objects", value: { key: "42" } },
  ])("replaces $label with own undefined keys", ({ value }) => {
    const raw = { q: value, environmentId: value, projectId: value, key: value };

    expect(notesSearchFromUrl(raw)).toStrictEqual(noSearch);
  });

  it("trims each param and ignores unrelated URL fields", () => {
    expect(
      notesSearchFromUrl({
        q: "  widget preview  ",
        environmentId: " laptop ",
        projectId: " widgets ",
        key: " 42 ",
        host: "notes",
        scope: "notes",
      }),
    ).toStrictEqual({
      q: "widget preview",
      environmentId: "laptop",
      projectId: "widgets",
      key: "42",
    });
  });

  it.each([
    { label: "one character", value: "a", expected: "a" },
    { label: "one below the limit", value: "a".repeat(199), expected: "a".repeat(199) },
    { label: "the exact limit", value: "a".repeat(200), expected: "a".repeat(200) },
    { label: "one past the limit", value: "a".repeat(201), expected: "a".repeat(200) },
    {
      label: "a full surrogate pair at the limit",
      value: `${"a".repeat(198)}😀z`,
      expected: `${"a".repeat(198)}😀`,
    },
    {
      label: "a split surrogate pair at the limit",
      value: `${"a".repeat(199)}😀`,
      expected: "a".repeat(199),
    },
  ])("trims before capping every param at $label", ({ value, expected }) => {
    const padded = ` ${value} `;

    expect(
      notesSearchFromUrl({ q: padded, environmentId: padded, projectId: padded, key: padded }),
    ).toStrictEqual({ q: expected, environmentId: expected, projectId: expected, key: expected });
  });

  it.each([
    { value: 42, expected: "42" },
    { value: 0, expected: "0" },
    { value: -1, expected: "-1" },
  ])("reads the bare number $value as a string in every param", ({ value, expected }) => {
    expect(
      notesSearchFromUrl({ q: value, environmentId: value, projectId: value, key: value }),
    ).toStrictEqual({ q: expected, environmentId: expected, projectId: expected, key: expected });
  });
});

describe("noteLinkOptions", () => {
  it("opens the full chip on /notes and clears the list query", () => {
    expect(noteLinkOptions(note)).toStrictEqual({
      to: "/notes",
      search: { q: undefined, environmentId: "laptop", projectId: "widgets", key: "42" },
    });
  });
});

describe("isSelectedNote", () => {
  const selection = { q: "preview", environmentId: "laptop", projectId: "widgets", key: 42 };

  it.each([
    { missing: ["environmentId"] },
    { missing: ["projectId"] },
    { missing: ["key"] },
    { missing: ["environmentId", "projectId"] },
    { missing: ["environmentId", "key"] },
    { missing: ["projectId", "key"] },
  ])("selects nothing without $missing", ({ missing }) => {
    const raw: Record<string, unknown> = { ...selection };
    for (const field of missing) delete raw[field];

    expect(isSelectedNote(notesSearchFromUrl(raw), note)).toBe(false);
  });

  it("selects nothing when the URL contains only a query", () => {
    expect(isSelectedNote(notesSearchFromUrl({ q: "preview" }), note)).toBe(false);
  });

  it.each([
    { field: "environmentId", value: "remote" },
    { field: "key", value: 43 },
  ])("selects nothing when only $field differs", ({ field, value }) => {
    expect(isSelectedNote(notesSearchFromUrl({ ...selection, [field]: value }), note)).toBe(false);
  });

  it("selects the note by environment and key when the link came from another project", () => {
    expect(isSelectedNote(notesSearchFromUrl({ ...selection, projectId: "gadgets" }), note)).toBe(
      true,
    );
  });

  it("selects the match regardless of the query", () => {
    expect(isSelectedNote(notesSearchFromUrl(selection), note)).toBe(true);
  });
});
