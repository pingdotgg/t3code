import { EnvironmentId, ThreadId } from "@t2code/contracts/baseSchemas";
import {
  SPACE_AGENT_REVIEW_MAX_BLOCKS,
  SpaceBlockId,
  SpaceCursorStaleError,
  SpaceLimitExceededError,
  SpacePageId,
  SpaceValidationError,
  type SpaceActor,
  type SpaceBlock,
  type SpacePageRevisionDiffResult,
  type SpacePageRevisionEntry,
  type SpacePageRevisionsResult,
  type SpaceRevisionBlockChange,
} from "@t2code/contracts/spaces";
import { msg } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { translatableError } from "../errors/translatable.ts";
import {
  SpaceAgentReviewMemory,
  finishSpaceAgentReview,
  keepSpaceAgentChanges,
  rejectedSpaceAgentChanges,
  spaceAgentReviewErrorMessage,
  spaceAgentReviewItems,
  spaceAgentReviewKey,
  spaceAgentReviewPending,
  spaceAgentReviewRejectAll,
  spaceAgentReviewStateFor,
  spaceAgentRun,
  spaceBlockReviewText,
  unkeepSpaceAgentChange,
  unrejectSpaceAgentChanges,
  withSpaceAgentReviewState,
} from "./agentReview.ts";

const page = SpacePageId.make("page");
const id = (value: string) => SpaceBlockId.make(value);
const agent = (threadId?: string): SpaceActor =>
  threadId === undefined
    ? { kind: "agent", label: "Outside" }
    : { kind: "agent", threadId: ThreadId.make(threadId) };
const user: SpaceActor = { kind: "user" };
const entry = (revision: number, actor: SpaceActor | null): SpacePageRevisionEntry => ({
  revision,
  createdAt: "2026-12-01T00:00:00.000Z",
  actor,
  blockIds: [],
  blockCount: 1,
});
const listing = (
  current: number,
  entries: readonly (readonly [number, SpaceActor | null])[],
): SpacePageRevisionsResult => ({
  pageId: page,
  revision: current,
  entries: entries.map(([revision, actor]) => entry(revision, actor)),
});

describe("spaceAgentRun", () => {
  it("finds nothing without an agent save", () => {
    expect(spaceAgentRun(listing(0, []))).toBeNull();
    expect(
      spaceAgentRun(
        listing(5, [
          [5, user],
          [4, null],
        ]),
      ),
    ).toBeNull();
  });

  it("is one agent save", () => {
    expect(
      spaceAgentRun(
        listing(5, [
          [5, agent("a")],
          [4, user],
        ]),
      ),
    ).toMatchObject({ first: 5, last: 5, current: 5, complete: true, key: "a:5:5" });
  });

  it("joins consecutive saves of one session", () => {
    const run = spaceAgentRun(
      listing(6, [
        [6, agent("a")],
        [5, agent("a")],
        [4, agent("a")],
        [3, user],
      ]),
    );
    expect(run).toMatchObject({ first: 4, last: 6, complete: true });
  });

  it("ends the run at another session", () => {
    const run = spaceAgentRun(
      listing(6, [
        [6, agent("a")],
        [5, agent("b")],
        [4, agent("a")],
      ]),
    );
    expect(run).toMatchObject({ first: 6, last: 6, complete: true });
  });

  it("still finds the run when the user saved after it", () => {
    const run = spaceAgentRun(
      listing(7, [
        [7, user],
        [6, user],
        [5, agent("a")],
        [4, agent("a")],
        [3, user],
      ]),
    );
    expect(run).toMatchObject({ first: 4, last: 5, current: 7, complete: true });
  });

  it("finds nothing behind a gap in retained revisions", () => {
    expect(
      spaceAgentRun(
        listing(7, [
          [7, user],
          [5, agent("a")],
        ]),
      ),
    ).toBeNull();
  });

  it("is incomplete when the entry before the run is not retained", () => {
    expect(
      spaceAgentRun(
        listing(6, [
          [6, agent("a")],
          [5, agent("a")],
        ]),
      ),
    ).toMatchObject({ first: 5, complete: false });
    expect(
      spaceAgentRun(
        listing(6, [
          [6, agent("a")],
          [5, agent("a")],
          [3, user],
        ]),
      ),
    ).toMatchObject({ first: 5, complete: false });
  });

  it("is complete when the run starts at the first revision", () => {
    expect(spaceAgentRun(listing(1, [[1, agent("a")]]))).toMatchObject({
      first: 1,
      complete: true,
    });
  });

  it("finds nothing when the run only changed the title or icon", () => {
    const titleOnly = listing(6, [
      [6, agent("a")],
      [5, user],
    ]);
    const [head, ...rest] = titleOnly.entries;
    if (head === undefined) throw new Error("fixture");
    expect(
      spaceAgentRun({ ...titleOnly, entries: [{ ...head, blockCount: 0 }, ...rest] }),
    ).toBeNull();
    const mixed = listing(6, [
      [6, agent("a")],
      [5, agent("a")],
      [4, user],
    ]);
    const [newest, ...older] = mixed.entries;
    if (newest === undefined) throw new Error("fixture");
    expect(
      spaceAgentRun({ ...mixed, entries: [{ ...newest, blockCount: 0 }, ...older] }),
    ).toMatchObject({ first: 5, last: 6 });
  });

  it("leaves synced saves out, which also end an agent's run", () => {
    const sync: SpaceActor = { kind: "agent", label: "Google Drive", sync: true };
    expect(spaceAgentRun(listing(3, [[3, sync]]))).toBeNull();
    expect(
      spaceAgentRun(
        listing(4, [
          [4, sync],
          [3, agent()],
          [2, sync],
          [1, agent()],
        ]),
      ),
    ).toMatchObject({ first: 3, last: 3 });
  });

  it("groups agents without a thread and ignores their labels", () => {
    const run = spaceAgentRun(
      listing(4, [
        [4, { kind: "agent", label: "One" }],
        [3, { kind: "agent", label: "Two" }],
        [2, user],
      ]),
    );
    expect(run).toMatchObject({ first: 3, last: 4, key: ":3:4" });
    expect(
      spaceAgentRun(
        listing(4, [
          [4, agent()],
          [3, agent("a")],
          [2, user],
        ]),
      ),
    ).toMatchObject({ first: 4 });
  });
});

const text = (value: string, extra: Record<string, unknown> = {}): SpaceBlock => ({
  id: id("x"),
  parentId: null,
  order: "1",
  version: 1,
  type: "paragraph",
  content: { runs: [{ text: value, marks: [] }] },
  ...extra,
});
const paragraph = (blockId: string, value: string, parentId: string | null = null): SpaceBlock => ({
  ...text(value),
  id: id(blockId),
  parentId: parentId === null ? null : id(parentId),
});
const change = (
  blockId: string,
  kind: SpaceRevisionBlockChange["change"],
  before: SpaceBlock | null,
  after: SpaceBlock | null,
): SpaceRevisionBlockChange => ({ blockId: id(blockId), change: kind, before, after });
const ready = (
  changes: readonly SpaceRevisionBlockChange[],
  truncated = false,
): SpacePageRevisionDiffResult => ({
  status: "ready",
  pageId: page,
  fromRevision: 1,
  toRevision: 3,
  total: changes.length,
  changes,
  truncated,
});
const run = { key: "a:2:3" };
const fresh = spaceAgentReviewStateFor(undefined, "k", run);
const states = (
  items: ReturnType<typeof spaceAgentReviewItems>,
): readonly (readonly [string, string])[] => items.map((item) => [item.change.blockId, item.state]);

describe("spaceAgentReviewItems", () => {
  const diff = ready([
    change("a", "changed", paragraph("a", "old"), paragraph("a", "new")),
    change("b", "added", null, paragraph("b", "added")),
    change("c", "moved", paragraph("c", "m"), null),
    change("d", "removed", paragraph("d", "gone"), null),
    change("e", "changed", paragraph("e", "1"), paragraph("e", "2")),
  ]);

  it("starts everything pending, moved aside", () => {
    expect(states(spaceAgentReviewItems({ diff, later: null, state: fresh }))).toEqual([
      ["a", "pending"],
      ["b", "pending"],
      ["c", "moved"],
      ["d", "pending"],
      ["e", "pending"],
    ]);
  });

  it("ranks moved over rejected over kept over edited since over pending", () => {
    const later = ready([
      change("a", "changed", paragraph("a", "new"), paragraph("a", "user edit")),
      change("b", "changed", paragraph("b", "added"), paragraph("b", "user edit")),
      change("c", "changed", paragraph("c", "m"), paragraph("c", "user edit")),
      change("d", "changed", paragraph("d", "x"), paragraph("d", "user edit")),
    ]);
    let state = keepSpaceAgentChanges(fresh, [id("a"), id("c"), id("e")]);
    state = rejectedSpaceAgentChanges(state, 9, [id("a"), id("c")]);
    const items = spaceAgentReviewItems({ diff, later, state });
    expect(states(items)).toEqual([
      ["a", "rejected"],
      ["b", "edited_since"],
      ["c", "moved"],
      ["d", "edited_since"],
      ["e", "kept"],
    ]);
    expect(items[0]?.rejectedAt).toBe(9);
    expect(items[1]?.rejectedAt).toBeNull();
  });

  it("treats a block back at the agent's content as pending again", () => {
    const later = ready([change("a", "changed", paragraph("a", "old"), paragraph("a", "new"))]);
    expect(states(spaceAgentReviewItems({ diff, later, state: fresh }))[0]).toEqual([
      "a",
      "pending",
    ]);
  });

  it("returns nothing for an unavailable comparison", () => {
    expect(
      spaceAgentReviewItems({
        diff: { status: "unavailable", pageId: page, reason: "expired" },
        later: null,
        state: fresh,
      }),
    ).toEqual([]);
  });

  it("carries a container's changed children with its reject", () => {
    const container = {
      ...paragraph("list", "list"),
      type: "bulleted_item",
    };
    const tree = ready([
      change("list", "added", null, container),
      change("kid", "added", null, paragraph("kid", "child", "list")),
      change("grandkid", "added", null, paragraph("grandkid", "deep", "kid")),
      change("other", "added", null, paragraph("other", "elsewhere")),
    ]);
    const items = spaceAgentReviewItems({ diff: tree, later: null, state: fresh });
    expect(items[0]?.rejectIds).toEqual(["list", "kid", "grandkid"]);
    expect(items[1]?.rejectIds).toEqual(["kid", "grandkid"]);
    expect(items[3]?.rejectIds).toEqual(["other"]);
  });

  it("carries a block moved out of a removed container with that container's reject", () => {
    const toggle = { ...paragraph("toggle", "toggle"), type: "toggle" };
    const inside = paragraph("x", "item", "toggle");
    const unwrapped = ready([
      change("toggle", "removed", toggle, null),
      change("x", "changed", inside, paragraph("x", "item")),
    ]);
    const items = spaceAgentReviewItems({ diff: unwrapped, later: null, state: fresh });
    expect(items[0]?.rejectIds).toEqual(["toggle", "x"]);
    expect(items[1]?.rejectIds).toEqual(["x"]);
  });

  it("leaves non-pending children out of a container's reject and caps the ids", () => {
    const changes = [
      change("list", "added", null, paragraph("list", "list")),
      ...Array.from({ length: 150 }, (_, index) =>
        change(`kid${index}`, "added", null, paragraph(`kid${index}`, "child", "list")),
      ),
    ];
    const state = keepSpaceAgentChanges(fresh, [id("kid0")]);
    const items = spaceAgentReviewItems({ diff: ready(changes), later: null, state });
    expect(items[0]?.rejectIds).toHaveLength(SPACE_AGENT_REVIEW_MAX_BLOCKS);
    expect(items[0]?.rejectIds).not.toContain("kid0");
    expect(items[1]?.rejectIds).toEqual([]);
  });

  it("fills the before and after text", () => {
    const [first] = spaceAgentReviewItems({ diff, later: null, state: fresh });
    expect([first?.before, first?.after]).toEqual(["old", "new"]);
  });
});

describe("spaceAgentReviewRejectAll", () => {
  const many = (count: number, truncated = false) =>
    ready(
      Array.from({ length: count }, (_, index) =>
        change(`b${index}`, "added", null, paragraph(`b${index}`, "x")),
      ),
      truncated,
    );
  const items = (diff: SpacePageRevisionDiffResult, state = fresh) =>
    spaceAgentReviewItems({ diff, later: null, state });

  it("is null when nothing is pending", () => {
    const diff = many(2);
    const state = keepSpaceAgentChanges(fresh, [id("b0"), id("b1")]);
    expect(spaceAgentReviewRejectAll(items(diff, state), diff)).toBeNull();
  });

  it("lists the pending ids", () => {
    const diff = many(3);
    const state = keepSpaceAgentChanges(fresh, [id("b1")]);
    expect(spaceAgentReviewRejectAll(items(diff, state), diff)).toEqual({
      blockIds: ["b0", "b2"],
    });
  });

  it("sends no ids when the whole run is untouched and too big to list", () => {
    const truncated = many(10, true);
    expect(spaceAgentReviewRejectAll(items(truncated), truncated)).toEqual({});
    const big = many(101);
    expect(spaceAgentReviewRejectAll(items(big), big)).toEqual({});
  });

  it("is null when the run is too big to list and partly decided", () => {
    const big = many(102);
    const state = keepSpaceAgentChanges(fresh, [id("b0")]);
    expect(spaceAgentReviewRejectAll(items(big, state), big)).toBeNull();
    const truncated = many(10, true);
    const decided = keepSpaceAgentChanges(fresh, [id("b0")]);
    expect(spaceAgentReviewRejectAll(items(truncated, decided), truncated)).toEqual({
      blockIds: ["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8", "b9"],
    });
  });

  it("is null for an unavailable comparison", () => {
    expect(
      spaceAgentReviewRejectAll([], { status: "unavailable", pageId: page, reason: "expired" }),
    ).toBeNull();
  });
});

describe("review memory", () => {
  it("starts fresh when the run changes", () => {
    const kept = keepSpaceAgentChanges(spaceAgentReviewStateFor(undefined, "k", run), [id("a")]);
    const memory = withSpaceAgentReviewState({}, "k", kept);
    expect(spaceAgentReviewStateFor(memory, "k", run).kept).toEqual(["a"]);
    expect(spaceAgentReviewStateFor(memory, "k", { key: "a:2:4" })).toEqual({
      run: "a:2:4",
      kept: [],
      rejected: [],
      done: false,
    });
  });

  it("keeps only the most recently set keys", () => {
    let memory: SpaceAgentReviewMemory = {};
    for (const key of ["one", "two", "three"])
      memory = withSpaceAgentReviewState(memory, key, { ...fresh, run: key }, 2);
    memory = withSpaceAgentReviewState(memory, "two", { ...fresh, run: "again" }, 2);
    expect(Object.keys(memory)).toEqual(["three", "two"]);
    expect(memory.two?.run).toBe("again");
  });

  it("keys by environment and page", () => {
    expect(spaceAgentReviewKey(EnvironmentId.make("e"), page)).not.toBe(
      spaceAgentReviewKey(EnvironmentId.make("e2"), page),
    );
  });

  it("keeps, unkeeps, rejects and unrejects", () => {
    let state = keepSpaceAgentChanges(fresh, [id("a"), id("b"), id("a")]);
    expect(state.kept).toEqual(["a", "b"]);
    state = unkeepSpaceAgentChange(state, id("a"));
    expect(state.kept).toEqual(["b"]);
    state = rejectedSpaceAgentChanges(state, 5, [id("c")]);
    state = rejectedSpaceAgentChanges(state, 7, [id("d")]);
    state = unrejectSpaceAgentChanges(state, 5);
    expect(state.rejected).toEqual([{ revision: 7, blockIds: ["d"] }]);
  });

  it("finishes the review when nothing is pending and reopens it otherwise", () => {
    const diff = ready([change("a", "added", null, paragraph("a", "x"))]);
    const pending = spaceAgentReviewItems({ diff, later: null, state: fresh });
    expect(spaceAgentReviewPending(pending)).toBe(1);
    expect(finishSpaceAgentReview(fresh, pending).done).toBe(false);
    const kept = keepSpaceAgentChanges(fresh, [id("a")]);
    const decided = spaceAgentReviewItems({ diff, later: null, state: kept });
    const done = finishSpaceAgentReview(kept, decided);
    expect(done.done).toBe(true);
    const undone = unkeepSpaceAgentChange(done, id("a"));
    const again = spaceAgentReviewItems({ diff, later: null, state: undone });
    expect(finishSpaceAgentReview(undone, again).done).toBe(false);
    expect(finishSpaceAgentReview(fresh, [])).toBe(fresh);
  });
});

describe("spaceBlockReviewText", () => {
  it("reads text blocks, code, tables, bookmarks, captions and clips", () => {
    expect(spaceBlockReviewText(null)).toBe("");
    expect(spaceBlockReviewText(paragraph("a", "  hello  "))).toBe("hello");
    expect(spaceBlockReviewText(paragraph("a", "x".repeat(300)))).toHaveLength(200);
    expect(
      spaceBlockReviewText({
        ...text(""),
        type: "code",
        content: { text: "let a = 1", language: "ts" },
      }),
    ).toBe("let a = 1");
    expect(
      spaceBlockReviewText({
        ...text(""),
        type: "table",
        content: {
          headerRow: true,
          rows: [
            [[{ text: "Name", marks: [] }], [{ text: "Qty", marks: [] }]],
            [[{ text: "Pear", marks: [] }], [{ text: "2", marks: [] }]],
          ],
        },
      }),
    ).toBe("Name Qty");
    expect(
      spaceBlockReviewText({
        ...text(""),
        type: "bookmark",
        content: { url: "https://example.com/a", title: "Example" },
      }),
    ).toBe("Example");
    expect(
      spaceBlockReviewText({
        ...text(""),
        type: "bookmark",
        content: { url: "https://example.com/a" },
      }),
    ).toBe("https://example.com/a");
    expect(
      spaceBlockReviewText({
        ...text(""),
        type: "image",
        content: { assetId: "asset", caption: [{ text: "A cat", marks: [] }] },
      }),
    ).toBe("A cat");
    expect(
      spaceBlockReviewText({ ...text(""), type: "image", content: { assetId: "asset" } }),
    ).toBe("");
    expect(spaceBlockReviewText({ ...text(""), type: "divider", content: {} })).toBe("");
    expect(spaceBlockReviewText({ ...text(""), type: "future_kind", content: { a: 1 } })).toBe("");
  });
});

describe("spaceAgentReviewErrorMessage", () => {
  it("names the cases and falls back", () => {
    expect(spaceAgentReviewErrorMessage(new SpaceCursorStaleError({ revision: 3 }))).toBe(
      "The page changed. Review the changes again.",
    );
    expect(
      spaceAgentReviewErrorMessage(new SpaceValidationError({ reason: "invalid_recovery_state" })),
    ).toBe("This change is no longer kept in version history.");
    expect(spaceAgentReviewErrorMessage(new SpaceValidationError({ reason: "trashed" }))).toBe(
      "Restore the page from Trash first.",
    );
    expect(
      spaceAgentReviewErrorMessage(
        new SpaceLimitExceededError({ limit: "maxMutationNodes", actual: 11, maximum: 10 }),
      ),
    ).toBe("Too many blocks to change at once. Use Version history instead.");
    expect(
      spaceAgentReviewErrorMessage(
        new SpaceLimitExceededError({ limit: "maxMutationBytes", actual: 11, maximum: 10 }),
      ),
    ).toBe("Too many blocks to change at once. Use Version history instead.");
    expect(spaceAgentReviewErrorMessage(new Error("boom"))).toBe(
      "Couldn't change the page. Try again.",
    );
    expect(
      spaceAgentReviewErrorMessage(translatableError(msg("Restore the page from Trash first."))),
    ).toBe("Restore the page from Trash first.");
  });
});
