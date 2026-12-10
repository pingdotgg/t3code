import {
  SpacePageSessionsResult,
  SpacePageSummary,
  SpaceSummary,
  type SpacePageId,
} from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  appendToPageAvailable,
  defaultSaveSpace,
  editedInSession,
  saveToPageAvailable,
  savePageChoices,
} from "./saveToPage";

const decodePage = Schema.decodeSync(SpacePageSummary);
const decodeSpace = Schema.decodeSync(SpaceSummary);
const NOW = "2026-12-10T00:00:00.000Z";
const page = (id: string, trashed = false) =>
  decodePage({
    id,
    spaceId: "space",
    title: id,
    revision: 1,
    rootOrder: "a",
    createdAt: NOW,
    updatedAt: NOW,
    ...(trashed ? { trash: { batchId: "batch", originalRootPageId: id, trashedAt: NOW } } : {}),
  });
const space = (id: string, isDefault: boolean) =>
  decodeSpace({
    id,
    title: id,
    isDefault,
    revision: 1,
    rootOrderRevision: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
const sessions = Schema.decodeSync(SpacePageSessionsResult)({
  items: [
    { pageId: "a", threadId: "thread", reasons: ["asked"], lastAt: NOW },
    { pageId: "b", threadId: "thread", reasons: ["referenced", "edited"], lastAt: NOW },
  ],
});
const pageId = (value: string) => value as SpacePageId;

it("offers new pages on Spaces v2 and appending only with appendBlocks", () => {
  expect(saveToPageAvailable(undefined)).toBe(false);
  expect(saveToPageAvailable({ version: 1 })).toBe(false);
  expect(saveToPageAvailable({ version: 2 })).toBe(true);
  expect(appendToPageAvailable({ version: 2 })).toBe(false);
  expect(appendToPageAvailable({ version: 2, features: { appendBlocks: true } })).toBe(true);
  expect(appendToPageAvailable({ version: 1, features: { appendBlocks: true } })).toBe(false);
});

it("lists each live page once, in order, up to the row limit", () => {
  const hits = [
    { page: page("a") },
    { page: page("a") },
    { page: page("gone", true) },
    { page: page("b") },
    { page: page("c") },
  ];
  expect(savePageChoices(hits).map((row) => row.id)).toEqual(["a", "b", "c"]);
  expect(savePageChoices(hits, 2).map((row) => row.id)).toEqual(["a", "b"]);
});

it("saves a new page to the default space, else the first", () => {
  expect(defaultSaveSpace([])).toBeNull();
  expect(defaultSaveSpace([space("one", false), space("two", true)])?.id).toBe("two");
  expect(defaultSaveSpace([space("one", false), space("two", false)])?.id).toBe("one");
});

it("reports a page edited in this session only for an edited reason", () => {
  expect(editedInSession(sessions, pageId("a"))).toBe(false);
  expect(editedInSession(sessions, pageId("b"))).toBe(true);
  expect(editedInSession(sessions, pageId("c"))).toBe(false);
  expect(editedInSession(sessions, undefined)).toBe(false);
  expect(editedInSession(null, pageId("b"))).toBe(false);
});
