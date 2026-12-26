import { SpaceBlockId } from "@t2code/contracts/spaces";
import { describe, expect, it } from "vite-plus/test";

import type {
  DriveBaseEntry,
  DriveConflict,
  DriveDocElement,
  DriveElement,
  DriveMergeResult,
  DrivePageElement,
} from "../types.ts";
import { driveElementText, hashDriveElement } from "./Element.ts";
import { mergeDrive, resolvedBaseEntry } from "./Merge.ts";

interface DocNode {
  readonly element: DriveElement;
  readonly locked: boolean;
}

interface State {
  readonly base: ReadonlyArray<DriveBaseEntry>;
  readonly page: ReadonlyArray<DrivePageElement>;
  readonly doc: ReadonlyArray<DocNode>;
}

const p = (text: string): DriveElement => ({ kind: "paragraph", runs: [{ text }] });
const rule: DriveElement = { kind: "divider" };
const picture: DriveElement = { kind: "image", objectId: "img" };
const node = (element: DriveElement, locked = false): DocNode => ({ element, locked });
const id = (value: string) => SpaceBlockId.make(value);
const block = (blockId: string, element: DriveElement): DrivePageElement => ({
  blockId: id(blockId),
  element,
});

/** Page and Doc as they are right after a sync of `elements`. */
function synced(...elements: Array<string | DriveElement>): State {
  const values = elements.map((value) => (typeof value === "string" ? p(value) : value));
  return {
    base: values.map((element, index) => ({
      blockId: id(`b${index}`),
      element,
      hash: hashDriveElement(element),
    })),
    page: values.map((element, index) => block(`b${index}`, element)),
    doc: values.map((element) => node(element)),
  };
}

const ranged = (doc: ReadonlyArray<DocNode>) => {
  let at = 1;
  return doc.map(({ element, locked }): DriveDocElement => {
    const startIndex = at;
    at += driveElementText(element).length + 1;
    return { element, locked, startIndex, endIndex: at };
  });
};

let ids = 0;

function merge(state: State, allowMassDeletion = true) {
  const doc = ranged(state.doc);
  const result = mergeDrive({
    base: state.base,
    page: state.page,
    doc,
    newBlockId: () => id(`new${ids++}`),
    allowMassDeletion,
  });
  return { result, doc };
}

function applyPage(page: ReadonlyArray<DrivePageElement>, ops: DriveMergeResult["pageOps"]) {
  const next = [...page];
  const find = (blockId: SpaceBlockId) => {
    const index = next.findIndex((item) => item.blockId === blockId);
    if (index < 0) throw new Error(`no block ${blockId}`);
    return index;
  };
  for (const op of ops) {
    if (op.kind === "delete") next.splice(find(op.blockId), 1);
    else if (op.kind === "update")
      next[find(op.blockId)] = { blockId: op.blockId, element: op.element };
    else {
      if (next.some((item) => item.blockId === op.blockId)) throw new Error("block exists");
      const at = op.afterBlockId === null ? 0 : find(op.afterBlockId) + 1;
      next.splice(at, 0, { blockId: op.blockId, element: op.element });
    }
  }
  return next;
}

/** Edits by the original indexes, as one Docs `batchUpdate` does when they only go down. */
function applyDoc(doc: ReadonlyArray<DriveDocElement>, ops: DriveMergeResult["docOps"]) {
  const next = doc.map((value) => ({ at: value.startIndex, value: value as DocNode, old: value }));
  let last = Number.POSITIVE_INFINITY;
  for (const op of ops) {
    const at = op.kind === "insert" ? op.index : op.target.startIndex;
    if (at > last) throw new Error("ops are not in descending order");
    last = at;
    if (op.kind === "insert") {
      const found = next.findIndex((item) => item.at >= at);
      const value = node(op.element);
      next.splice(found < 0 ? next.length : found, 0, { at, value, old: undefined as never });
      continue;
    }
    if (op.target.locked) throw new Error("wrote a locked element");
    const found = next.findIndex((item) => item.old === op.target);
    if (found < 0) throw new Error("target moved or gone");
    if (op.kind === "delete") next.splice(found, 1);
    else next[found] = { ...next[found]!, value: node(op.element) };
  }
  return next.map(({ value }) => node(value.element, value.locked));
}

function sync(state: State, allowMassDeletion = true) {
  const { result, doc } = merge(state, allowMassDeletion);
  const next: State = {
    base: result.nextBase,
    page: applyPage(state.page, result.pageOps),
    doc: applyDoc(doc, result.docOps),
  };
  return { result, next, halves: { page: next.page, doc: next.doc } };
}

const texts = (side: ReadonlyArray<{ readonly element: DriveElement }>) =>
  side.map(({ element }) =>
    element.kind === "divider" || element.kind === "image"
      ? element.kind
      : driveElementText(element),
  );

const writes = (result: DriveMergeResult) => [...result.pageOps, ...result.docOps];

/** Both sides must hold the same content in the same order, outside open conflicts. */
function expectAgreement(state: State, conflicts: ReadonlyArray<DriveConflict>, label: string) {
  const hidden = new Set(conflicts.map((conflict) => conflict.blockId));
  const page = state.page
    .filter((item) => !hidden.has(item.blockId))
    .map((item) => hashDriveElement(item.element));
  const doc = state.doc.map((item) => hashDriveElement(item.element));
  const google = conflicts.flatMap((c) => (c.google ? [hashDriveElement(c.google)] : []));
  // A conflicted Doc element may repeat other text, so any one copy may be the one left out.
  const matches = (i: number, j: number, left: ReadonlyArray<string>): boolean => {
    if (j === doc.length) return i === page.length;
    if (page[i] === doc[j] && matches(i + 1, j + 1, left)) return true;
    const at = left.indexOf(doc[j]!);
    return at >= 0 && matches(i, j + 1, left.toSpliced(at, 1));
  };
  expect(matches(0, 0, google), `${label}: ${JSON.stringify([page, doc])}`).toBe(true);
}

describe("mergeDrive", () => {
  it("writes nothing when nothing changed, however Google splits the runs", () => {
    const state = synced("a", "same", "same", rule, picture);
    const doc = [...state.doc];
    doc[0] = node({ kind: "paragraph", runs: [{ text: "" }, { text: "a" }] });
    const { result } = merge({ ...state, doc }, false);
    expect(writes(result)).toEqual([]);
    expect(result.nextBase.map((entry) => entry.blockId)).toEqual(
      state.base.map((entry) => entry.blockId),
    );
  });

  it("carries each side's edits, inserts, deletes and moves to the other", () => {
    const state = synced("one", "two", "three", "four", "five");
    const { next, result } = sync({
      ...state,
      page: [
        block("b0", p("one, edited in Spaces")),
        block("x", p("added in Spaces")),
        block("b1", p("two")),
        block("b2", p("three")),
        block("b3", p("four")),
      ],
      doc: [node(p("four")), ...state.doc.slice(0, 3), node(p("five"))],
    });
    const expected = ["four", "one, edited in Spaces", "added in Spaces", "two", "three"];
    expect(texts(next.page)).toEqual(expected);
    expect(texts(next.doc)).toEqual(expected);
    expect(result.conflicts).toEqual([]);
    expect(writes(merge(next).result)).toEqual([]);
  });

  it.each([
    ["both edit", [p("ours")], [p("theirs")]],
    ["delete in Spaces, edit in Google", [], [p("the original text, edited")]],
    ["edit in Spaces, delete in Google", [p("the original text, edited")], []],
  ])("keeps both versions and writes neither: %s", (_, ours, theirs) => {
    const state = synced("first", "the original text", "last");
    const edited: State = {
      ...state,
      page: [state.page[0]!, ...ours.map((value) => block("b1", value)), state.page[2]!],
      doc: [state.doc[0]!, ...theirs.map((value) => node(value)), state.doc[2]!],
    };
    const first = sync(edited);
    expect(writes(first.result)).toEqual([]);
    expect(first.result.conflicts).toMatchObject([{ canKeepSpaces: true }]);
    const again = sync(first.next);
    expect(writes(again.result)).toEqual([]);
    expect(again.result.conflicts).toEqual(first.result.conflicts);

    // Other blocks keep syncing while it is open.
    const later = sync({
      ...again.next,
      page: [...again.next.page, block("x", p("added later"))],
    });
    expect(texts(later.next.doc).at(-1)).toBe("added later");
    expect(later.result.conflicts).toEqual(first.result.conflicts);

    for (const keep of ["spaces", "google"] as const) {
      const [conflict] = first.result.conflicts;
      const entry = resolvedBaseEntry(conflict!, keep);
      const base = again.next.base.flatMap((value) =>
        value.blockId === conflict!.blockId ? (entry ? [entry] : []) : [value],
      );
      const settled = sync({ ...again.next, base }).next;
      const winner = keep === "spaces" ? ours : theirs;
      const expected = ["first", ...winner.map(driveElementText), "last"];
      expect(texts(settled.page)).toEqual(expected);
      expect(texts(settled.doc)).toEqual(expected);
    }
  });

  it("never glues an open conflict onto a paragraph it has nothing to do with", () => {
    const state = synced("Shopping list: milk and eggs", "Call the dentist on Monday", "End");
    const shopping = p("Shopping list: milk, eggs, bread");
    const dentist = p("Tuesday now. Call the dentist on Monday");
    const first = sync({
      ...state,
      page: [block("b0", shopping), state.page[2]!],
      doc: [node(dentist), state.doc[2]!],
    });
    // Keeping Google restores the line Spaces deleted, not the other conflict's missing one.
    const entry = resolvedBaseEntry(
      first.result.conflicts.find((conflict) => conflict.blockId === "b1")!,
      "google",
    );
    const restored = sync({
      ...first.next,
      base: first.next.base.flatMap((value) =>
        value.blockId === "b1" ? (entry ? [entry] : []) : [value],
      ),
    });
    expect(texts(restored.next.page)).toContain(driveElementText(dentist));
    expect(restored.result.conflicts).toMatchObject([{ blockId: "b0", google: null }]);

    // Nor does what is typed there later become Google's version of the shopping list.
    const typed = node(p("Project deadline moved to March"));
    const later = sync({ ...restored.next, doc: [typed, ...restored.next.doc] });
    expect(texts(later.next.page)).toContain("Project deadline moved to March");
    expect(later.result.conflicts).toEqual(restored.result.conflicts);
  });

  it("keeps the block of a paragraph edited while its neighbour moved past it", () => {
    const state = synced("Agenda", "Budget is 100", "End");
    const { next } = sync({
      ...state,
      doc: [node(p("Budget is 1100")), state.doc[0]!, state.doc[2]!],
    });
    expect(next.page.map((item) => item.blockId)).toEqual(["b1", "b0", "b2"]);
    expect(texts(next.page)).toEqual(["Budget is 1100", "Agenda", "End"]);
  });

  it("asks before dropping an edit when the Doc removes one of two identical paragraphs", () => {
    const state = synced("same", "same");
    const { next, result } = sync({
      ...state,
      page: [state.page[0]!, block("b1", p("same, but edited"))],
      doc: [state.doc[0]!],
    });
    expect(texts(next.page)).toEqual(["same", "same, but edited"]);
    expect(result.conflicts.map((conflict) => conflict.blockId)).toEqual(["b1"]);
    expect(writes(sync(next).result)).toEqual([]);
  });

  it("does not duplicate a repeat of existing text after a crash before the base commit", () => {
    const state = synced("same");
    const first = sync({ ...state, page: [block("x", p("same")), state.page[0]!] });
    const again = sync({ ...first.next, base: state.base });
    expect(writes(again.result)).toEqual([]);
    expect(texts(again.next.doc)).toEqual(["same", "same"]);
  });

  it("never writes a locked element or an image, and keeps their place", () => {
    const state = synced("intro", "has a chip", picture, "outro");
    const doc = [state.doc[0]!, node(p("has a chip"), true), state.doc[2]!, state.doc[3]!];
    const edited = sync({
      ...state,
      doc,
      page: [state.page[0]!, block("b1", p("chip rewritten")), state.page[3]!],
    });
    expect(edited.result.docOps).toEqual([]);
    expect(edited.result.conflicts).toMatchObject([{ canKeepSpaces: false }]);
    expect(texts(edited.next.doc)).toEqual(["intro", "has a chip", "image", "outro"]);
    const removed = sync({ ...state, doc, page: [state.page[0]!, state.page[2]!] });
    expect(texts(removed.next.doc)).toEqual(["intro", "has a chip", "image"]);
    expect(removed.result.conflicts).toMatchObject([{ canKeepSpaces: false }]);
  });

  it.each([
    ["google", { page: [], doc: undefined }],
    ["spaces", { page: undefined, doc: [] }],
  ])("stops before deleting most of the %s side", (side, emptied) => {
    const state = synced("a", "b", "c");
    const input = {
      base: state.base,
      page: emptied.page ?? state.page,
      doc: emptied.doc ?? state.doc,
    };
    const { result } = merge(input, false);
    expect(writes(result)).toEqual([]);
    expect(result.guard).toEqual({ side, deleted: 3, total: 3 });
    expect(result.nextBase).toBe(state.base);
    expect(writes(merge(input).result)).toHaveLength(3);
  });

  it("counts emptied lines as deleted, and takes a confirmed guard", () => {
    const state = synced("a", "b", "c");
    const emptied = { ...state, page: [0, 1, 2].map((index) => block(`b${index}`, p(""))) };
    expect(merge(emptied, false).result.guard).toEqual({ side: "google", deleted: 3, total: 3 });
    expect(texts(sync(emptied).next.doc)).toEqual(["", "", ""]);
  });

  it("never asks the Doc to insert a divider or an image", () => {
    const state = synced("a", "b", "c");
    const { result, next } = sync({
      ...state,
      page: [state.page[0]!, block("b1", rule), block("x", picture), state.page[2]!],
    });
    expect(result.docOps.map((op) => op.kind)).toEqual(["delete"]);
    expect(texts(next.page)).toEqual(["a", "divider", "image", "c"]);
    expect(texts(next.doc)).toEqual(["a", "c"]);
    expect(writes(sync(next).result)).toEqual([]);
  });

  it("takes a blank line typed beside a table without moving the table", () => {
    const table = (text: string): DriveElement => ({
      kind: "table",
      headerRow: false,
      rows: [[[{ text }]]],
    });
    const state = synced("intro", table("cell"));
    // The empty line Docs keeps after a trailing table.
    const doc = ranged([...state.doc, node(p(""))]).map((value, index) =>
      index === 2 ? { ...value, filler: true as const } : value,
    );
    const blank = block("blank", p(""));
    const [intro, cell] = [state.page[0]!, state.page[1]!];
    const typed = block("b1", table("typed"));
    const run = (page: ReadonlyArray<DrivePageElement>) =>
      mergeDrive({
        base: state.base,
        page,
        doc,
        newBlockId: () => id("new"),
        allowMassDeletion: true,
      });

    for (const next of [cell, typed]) {
      const above = run([intro, blank, next]);
      expect(above.pageOps).toEqual([]);
      expect(above.docOps.filter((op) => op.kind !== "update")).toEqual([
        { kind: "insert", index: doc[1]!.startIndex, element: p("") },
      ]);
    }
    // Typed below the table, it is the line already there.
    expect(writes(run([intro, cell, blank]))).toEqual([]);
  });

  const table = (...cells: Array<string>): DriveElement => ({
    kind: "table",
    headerRow: false,
    rows: [cells.map((text) => [{ text }])],
  });
  const item = (text: string, depth = 0): DriveElement => ({
    kind: "bulleted_item",
    depth,
    runs: [{ text }],
  });
  /** The line Docs keeps before and after a table. */
  const filled = (state: State, ...at: ReadonlyArray<number>) =>
    ranged(state.doc).map((value, index) =>
      at.includes(index) ? { ...value, filler: true as const } : value,
    );
  const run = (state: State, doc: ReadonlyArray<DriveDocElement>) =>
    mergeDrive({
      base: state.base,
      page: state.page,
      doc,
      newBlockId: () => id(`new${ids++}`),
      allowMassDeletion: true,
    });

  it("merges a change of nesting with a change of text, and records only a level that fits", () => {
    const state = synced(item("parent"), item("child", 1), "end");
    const both = sync({
      ...state,
      page: [state.page[0]!, block("b1", item("child, edited", 1)), state.page[2]!],
      doc: [state.doc[0]!, node(item("child")), state.doc[2]!],
    });
    expect(both.result.conflicts).toEqual([]);
    expect(both.next.doc[1]!.element).toEqual(item("child, edited"));

    // Nested on the page under an item the Doc dropped, so there is nothing to sit under.
    const orphaned = sync({
      ...state,
      page: [...state.page.slice(0, 2), block("x", item("new", 1)), state.page[2]!],
      doc: [state.doc[2]!],
    });
    expect(orphaned.result.nextBase.map((entry) => entry.element)).toEqual([item("new"), p("end")]);
  });

  it("leaves the Doc's indent alone under a line in conflict, and follows it once that ends", () => {
    const state = synced("Plan", "Step one", "end");
    const first = sync({
      ...state,
      page: [block("b0", p("Plan for May")), ...state.page.slice(1)],
      doc: [node(item("Plan")), node(item("Step one", 1)), state.doc[2]!],
    });
    expect(first.result.conflicts).toMatchObject([{ blockId: "b0" }]);
    expect(first.result.docOps).toEqual([]);
    // On the page the line above is still a paragraph, so there is nothing to nest under.
    expect(first.next.page[1]!.element).toEqual(item("Step one"));
    const again = sync(first.next);
    expect(writes(again.result)).toEqual([]);
    expect(again.next.doc[1]!.element).toEqual(item("Step one", 1));

    const entry = resolvedBaseEntry(first.result.conflicts[0]!, "google");
    const base = again.next.base.map((value) => (value.blockId === "b0" ? entry! : value));
    const settled = sync({ ...again.next, base });
    expect(settled.result.docOps).toEqual([]);
    expect(settled.next.page[1]!.element).toEqual(item("Step one", 1));
  });

  it.each(["page", "doc"] as const)(
    "takes a delete on the %s of an item only the other side can indent",
    (deletedOn) => {
      const state = synced("Plan", "Step one", "end");
      // The line above conflicts, so the page keeps it a paragraph while the Doc nests under it.
      const first = sync({
        ...state,
        page: [block("b0", p("Plan for May")), ...state.page.slice(1)],
        doc: [node(item("Plan")), node(item("Step one", 1)), state.doc[2]!],
      });
      const { next } = first;
      const without = <A>(side: ReadonlyArray<A>) => [side[0]!, side[2]!];
      const { result } = sync(
        deletedOn === "page"
          ? { ...next, page: without(next.page) }
          : { ...next, doc: without(next.doc) },
      );
      expect(result.conflicts.map((conflict) => conflict.blockId)).toEqual(["b0"]);
      expect(writes(result)).toMatchObject([{ kind: "delete" }]);
    },
  );

  it("keeps a page indent past a nested paragraph the Doc holds at the top", () => {
    const state = synced(item("item"), "note", item("sub"), "end");
    const [parent, note, , end] = state.page;
    const held = { ...note!, held: true as const };
    const indented = sync({
      ...state,
      page: [parent!, held, block("b2", item("sub", 1)), end!],
    });
    expect(writes(indented.result)).toEqual([]);
    expect(writes(sync(indented.next).result)).toEqual([]);
  });

  it("keeps a sub-item added after a nested paragraph, which the Doc takes at the top", () => {
    const state = synced(item("item"), "note", "end");
    const [parent, note, end] = state.page;
    const added = sync({
      ...state,
      page: [parent!, { ...note!, held: true as const }, block("x", item("new", 1)), end!],
    });
    expect(added.result.pageOps).toEqual([]);
    expect(added.result.docOps).toMatchObject([{ kind: "insert", element: item("new") }]);
    expect(writes(sync(added.next).result)).toEqual([]);
  });

  it.each([
    ["a divider", rule],
    ["the same words", p("Action items")],
  ])("never retypes an untouched line to pair %s added on both sides", (_, added) => {
    const state = synced("Alpha", "Beta", "Gamma");
    const [alpha, beta, gamma] = state.page;
    const [first, second, third] = state.doc;
    const { result, next } = sync({
      ...state,
      page: [alpha!, block("x", added), beta!, gamma!],
      doc: [first!, second!, node(added), third!],
    });
    expect(result.docOps.filter((op) => op.kind !== "insert")).toEqual([]);
    for (const op of result.docOps) expect(op).toMatchObject({ kind: "insert", element: added });
    expect(writes(sync(next).result)).toEqual([]);
  });

  it.each([
    ["a line down past it", ["Intro", "Note", "cell", "End"], ["Intro", "cell", "Note", "End"]],
    ["a line up past it", ["Intro", "cell", "Note", "End"], ["Intro", "Note", "cell", "End"]],
    ["it down past two lines", ["cell", "Intro", "Note", "End"], ["Intro", "Note", "cell", "End"]],
  ])("never rebuilds a table in the Doc for a drag of %s", (_, from, to) => {
    const element = (text: string) => (text === "cell" ? table(text) : p(text));
    const state = synced(...from.map(element));
    const page = to.map((text) => state.page[from.indexOf(text)]!);
    const { result, next } = sync({ ...state, page });
    for (const op of result.docOps)
      expect(op.kind === "insert" ? op.element.kind : op.target.element.kind).not.toBe("table");
    expect(texts(next.doc)).toEqual(texts(page));
    expect(texts(next.page)).toEqual(texts(page));
    expect(writes(sync(next).result)).toEqual([]);
  });

  it("puts a table back rather than move it past another table", () => {
    const state = synced(table("one"), table("two"));
    const { result, next } = sync({ ...state, page: state.page.toReversed() });
    expect(result.docOps).toEqual([]);
    expect(texts(next.page)).toEqual(["one", "two"]);
  });

  it.each([
    ["the line above is gone", []],
    ["a new line replaced the one above", [node(p("Quarterly revenue"))]],
  ])("keeps one table when the Doc rewrites it and %s", (_, above) => {
    const state = synced("heading", table("a", "b"));
    const { result, next } = sync({
      ...state,
      page: [state.page[0]!, block("b1", table("a"))],
      doc: [...above, node(table("c", "d", "e"))],
    });
    expect(result.conflicts).toMatchObject([{ blockId: "b1", google: { kind: "table" } }]);
    expect(next.page.filter((value) => value.element.kind === "table")).toHaveLength(1);
  });

  it("keeps one table when it is rewritten between the lines Docs keeps around it", () => {
    const state = synced(table("a"), "");
    const edited: State = {
      ...state,
      page: [block("b0", table("a", "ours")), state.page[1]!],
      doc: [node(p("")), node(table("a", "theirs")), node(p(""))],
    };
    const result = run(edited, filled(edited, 0, 2));
    expect(result.conflicts).toMatchObject([{ blockId: "b0", google: { kind: "table" } }]);
    expect(result.pageOps).toEqual([]);
  });

  it("does not bring back a line the Doc deleted as the one a table needs", () => {
    const state = synced("a", "", table("t"));
    const edited: State = {
      ...state,
      page: [state.page[0]!, block("b1", p("ours")), state.page[2]!],
      doc: [state.doc[0]!, state.doc[2]!],
    };
    const first = sync(edited);
    expect(first.result.conflicts).toMatchObject([{ blockId: "b1", google: null }]);
    const withBlank = [...first.next.doc];
    withBlank.splice(1, 0, node(p("")));
    const again = run(first.next, filled({ ...first.next, doc: withBlank }, 1));
    expect(again.docOps).toEqual([]);
    expect(again.conflicts).toEqual(first.result.conflicts);
  });

  it("records what a moved block holds when the Doc takes the page's edit of it", () => {
    const state = synced("first", table("a", "b"), "last");
    const [first, cells, last] = state.doc;
    const edited: State = {
      ...state,
      page: [state.page[0]!, block("b1", table("a")), state.page[2]!],
      doc: [cells!, first!, last!],
    };
    const { result, next } = sync(edited);
    // The page never took the move, and the table is typed in again.
    const page = [state.page[0]!, block("b1", table("z")), state.page[2]!];
    const again = sync({ base: result.docBase, page, doc: next.doc });
    expect(again.result.conflicts).toEqual([]);
    expect(texts(again.next.doc)).toContain("z");
  });

  it("does not hold an unrelated new line against one deleted on the page", () => {
    const state = synced("a", "buy milk and eggs", "c");
    const { result, next } = sync({
      ...state,
      page: [state.page[0]!, state.page[2]!],
      doc: [state.doc[0]!, node(p("Quarterly revenue")), state.doc[2]!],
    });
    expect(result.conflicts).toEqual([]);
    expect(texts(next.page)).toEqual(["a", "Quarterly revenue", "c"]);
  });

  it("knows a short line that was typed on beside a new one", () => {
    const state = synced("a", "Todo", "c");
    const typed = p("Todo list for the whole team this week");
    const { result } = sync({
      ...state,
      page: [state.page[0]!, block("b1", p("Todo, Sam")), state.page[2]!],
      doc: [state.doc[0]!, node(p("Agenda")), node(typed), state.doc[2]!],
    });
    expect(result.conflicts).toMatchObject([{ blockId: "b1", google: typed }]);
  });

  it("lets half be deleted without asking", () => {
    const state = synced("a", "b", "c", "d");
    const { result } = merge({ ...state, doc: state.doc.slice(2) }, false);
    expect(result.guard).toBeNull();
    expect(result.pageOps).toHaveLength(2);
  });
});

/** mulberry32 */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return (bound: number) => Math.floor(next() * bound);
}

const WORDS = ["", "todo", "note", "the quick brown fox", "the quick brown dog", "agenda"];

type Edit = "edit" | "delete" | "move" | "insert";

/** Random edits to one side; `fresh` text appears nowhere else. */
function scramble<A>(
  side: ReadonlyArray<A>,
  pick: (bound: number) => number,
  options: {
    readonly make: (text: string) => A;
    readonly edit: (value: A, suffix: string) => A;
    readonly movable: (value: A) => boolean;
    readonly tag: string;
  },
) {
  const next = [...side];
  const fresh: Array<string> = [];
  const touched = new Set<A>();
  const count = pick(5);
  for (let step = 0; step < count; step++) {
    const kind = (["edit", "delete", "move", "insert"] as const)[pick(4)] as Edit;
    const at = pick(next.length + 1);
    const token = `<${options.tag}${step}>`;
    if (kind === "insert") {
      const value = options.make(pick(3) === 0 ? WORDS[pick(WORDS.length)]! : `new ${token}`);
      if (driveElementText((value as DocNode).element).includes(token)) fresh.push(token);
      touched.add(value);
      next.splice(at, 0, value);
      continue;
    }
    const value = next[at];
    if (value === undefined || !options.movable(value)) continue;
    touched.add(value);
    next.splice(at, 1);
    if (kind === "move") next.splice(pick(next.length + 1), 0, value);
    if (kind === "edit") {
      const edited = options.edit(value, token);
      touched.add(edited);
      fresh.push(token);
      next.splice(at, 0, edited);
    }
  }
  // A later step may have dropped what an earlier one wrote.
  const written = next.map((value) => driveElementText((value as DocNode).element)).join("\n");
  return { next, fresh: fresh.filter((token) => written.includes(token)), touched };
}

function scenario(seed: number) {
  const pick = random(seed);
  const state = synced(
    ...Array.from({ length: pick(8) }, (_, index): DriveElement => {
      const roll = pick(10);
      if (roll === 0) return rule;
      if (roll === 1) return { kind: "image", objectId: `img${index}` };
      return p(roll < 6 ? WORDS[pick(WORDS.length)]! : `line ${index} of seed ${seed}`);
    }),
  );
  const locked = state.doc.map((value) => (pick(10) === 0 ? node(value.element, true) : value));
  const append = (element: DriveElement, suffix: string) =>
    p(`${driveElementText(element)} ${suffix}`);
  const isText = (element: DriveElement) => element.kind === "paragraph";
  const ours = scramble(state.page, pick, {
    tag: "s",
    make: (text) => block(`x${ids++}`, p(text)),
    edit: (value, suffix) => block(value.blockId, append(value.element, suffix)),
    movable: (value) => isText(value.element),
  });
  const theirs = scramble(locked, pick, {
    tag: "g",
    make: (text) => node(p(text)),
    edit: (value, suffix) => node(append(value.element, suffix)),
    movable: (value) => !value.locked && isText(value.element),
  });
  return { state: { base: state.base, page: ours.next, doc: theirs.next }, ours, theirs };
}

describe("mergeDrive with random edits", () => {
  const seeds = Array.from({ length: 3000 }, (_, index) => index + 1);

  it("converges, loses no one-sided edit, and then has nothing to do", () => {
    for (const seed of seeds) {
      const { state, ours, theirs } = scenario(seed);
      const { result, next } = sync(state);
      expectAgreement(next, result.conflicts, `seed ${seed}`);

      const spaces = texts(next.page).join("\n");
      const google = texts(next.doc).join("\n");
      for (const token of [...ours.fresh, ...theirs.fresh]) {
        const offered = result.conflicts.some((conflict) =>
          [conflict.spaces, conflict.google].some(
            (value) => value && driveElementText(value).includes(token),
          ),
        );
        if (offered) continue;
        expect(spaces, `seed ${seed}`).toContain(token);
        expect(google, `seed ${seed}`).toContain(token);
      }
      // Blocks neither side touched stay on both.
      for (const item of state.page) {
        if (ours.touched.has(item) || !item.element.kind.startsWith("para")) continue;
        const text = driveElementText(item.element);
        if (!text.startsWith("line ")) continue;
        const there = [...theirs.touched].some(
          (value) => driveElementText((value as DocNode).element) === text,
        );
        if (!there) expect(google, `seed ${seed}`).toContain(text);
      }

      const again = sync(next);
      expect(writes(again.result), `seed ${seed}`).toEqual([]);
      const byId = (list: ReadonlyArray<DriveConflict>) =>
        list.map((conflict) => conflict.conflictId).sort();
      expect(byId(again.result.conflicts), `seed ${seed}`).toEqual(byId(result.conflicts));
    }
  });

  it("converges from the recorded base when the Doc took a write the page never followed", () => {
    for (const seed of seeds) {
      const { state, ours, theirs } = scenario(seed);
      const { result, halves } = sync(state);
      const after = sync({ base: result.docBase, page: state.page, doc: halves.doc });
      expectAgreement(after.next, after.result.conflicts, `seed ${seed}`);
      for (const token of [...ours.fresh, ...theirs.fresh]) {
        for (const side of [texts(after.next.page), texts(after.next.doc)]) {
          const count = side.filter((text) => text.includes(token)).length;
          expect(count, `seed ${seed} ${token}`).toBeLessThanOrEqual(1);
        }
      }
      expect(writes(sync(after.next).result), `seed ${seed}`).toEqual([]);
    }
  });

  it("converges without duplicates when only one of the two writes landed", () => {
    for (const seed of seeds) {
      const { state, ours, theirs } = scenario(seed);
      const { halves } = sync(state);
      for (const half of [{ page: halves.page }, { doc: halves.doc }]) {
        const { result, next } = sync({ ...state, ...half });
        expectAgreement(next, result.conflicts, `seed ${seed}`);
        for (const token of [...ours.fresh, ...theirs.fresh]) {
          for (const side of [texts(next.page), texts(next.doc)]) {
            const count = side.filter((text) => text.includes(token)).length;
            expect(count, `seed ${seed} ${token}`).toBeLessThanOrEqual(1);
          }
        }
        expect(writes(sync(next).result), `seed ${seed}`).toEqual([]);
      }
    }
  });
});

describe("an element the page cannot hold", () => {
  it("leaves both sides as they are, whichever of them changed", () => {
    const table: DriveElement = { kind: "table", headerRow: false, rows: [[[{ text: "cell" }]]] };
    const state = synced("a", table);
    const doc = ranged(state.doc).map((value, index) =>
      index === 1 ? { ...value, locked: true, opaque: true as const } : value,
    );
    const edited: DriveElement = { ...table, rows: [[[{ text: "typed" }]]] };
    for (const page of [state.page, [state.page[0]!, block("b1", edited)], [state.page[0]!]]) {
      const result = mergeDrive({
        base: state.base,
        page,
        doc,
        newBlockId: () => id("new"),
        allowMassDeletion: true,
      });
      expect([result.pageOps, result.docOps, result.conflicts]).toEqual([[], [], []]);
      // Recorded, so the block can be marked as not synced.
      expect(result.nextBase).toEqual([state.base[0], { ...state.base[1], opaque: true }]);
      const readable = mergeDrive({
        base: result.nextBase,
        page: state.page,
        doc: ranged(state.doc),
        newBlockId: () => id("new"),
        allowMassDeletion: true,
      });
      expect(readable.nextBase).toEqual(state.base);
    }
  });

  it("holds the Doc line of a nested block until the Doc changes it", () => {
    const state = synced("a", "nested since", "c");
    const [first, , third] = state.doc;
    const page = [state.page[0]!, { ...state.page[1]!, held: true as const }, state.page[2]!];
    const run = (doc: ReadonlyArray<DocNode>) =>
      mergeDrive({
        base: state.base,
        page,
        doc: ranged(doc),
        newBlockId: () => id("new"),
        allowMassDeletion: true,
      });
    const unchanged = run(state.doc);
    expect([unchanged.pageOps, unchanged.docOps, unchanged.conflicts]).toEqual([[], [], []]);
    expect(unchanged.nextBase).toEqual(state.base);

    // What the Doc makes of it arrives as its own block; the held one is left to the page.
    const edited = run([first!, node(p("edited")), third!]);
    expect([edited.pageOps, edited.docOps, edited.conflicts]).toEqual([
      [{ kind: "insert", blockId: "new", afterBlockId: "b0", element: p("edited") }],
      [],
      [],
    ]);
    expect(edited.nextBase.map((entry) => entry.blockId)).toEqual(["b0", "new", "b2"]);

    const deleted = run([first!, third!]);
    expect([deleted.pageOps, deleted.docOps, deleted.conflicts]).toEqual([[], [], []]);
    expect(deleted.nextBase.map((entry) => entry.blockId)).toEqual(["b0", "b2"]);
  });
});
