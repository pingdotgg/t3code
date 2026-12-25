import type { SpaceBlock } from "@t2code/contracts/spaces";
import { assert, describe, it } from "@effect/vitest";

import type { DriveDocOp, DriveElement, GoogleDocument } from "../types.ts";
import { elementBlockContent, pageElements } from "./blocks.ts";
import { blockId, googleDoc, para, table } from "./doc.testkit.ts";
import { docElements } from "./fromGoogle.ts";
import { docRequests } from "./requests.ts";

interface Applied {
  readonly insertText?: { location: { index: number }; text: string };
  readonly deleteContentRange?: { range: { startIndex: number; endIndex: number } };
}

/** Replays text edits on a paragraph-only body, refusing what Docs would refuse. */
function replay(document: GoogleDocument, requests: ReadonlyArray<unknown>) {
  let body = document.body.content
    .flatMap((element) => element.paragraph?.elements ?? [])
    .map((element) => element.textRun?.content ?? "")
    .join("");
  for (const request of requests as ReadonlyArray<Applied>) {
    if (request.insertText) {
      const at = request.insertText.location.index - 1;
      assert.isTrue(at >= 0 && at < body.length, "insert outside the body");
      body = body.slice(0, at) + request.insertText.text + body.slice(at);
    } else if (request.deleteContentRange) {
      const { startIndex, endIndex } = request.deleteContentRange.range;
      assert.isTrue(endIndex > startIndex && endIndex - 1 < body.length, "deletes last newline");
      const removed = body.slice(startIndex - 1, endIndex - 1);
      assert.isTrue(removed.isWellFormed(), "splits a surrogate pair");
      body = body.slice(0, startIndex - 1) + body.slice(endIndex - 1);
    }
  }
  return body.split("\n").slice(0, -1);
}

const text = (value: string): DriveElement => ({ kind: "paragraph", runs: [{ text: value }] });
const update = (document: GoogleDocument, at: number, element: DriveElement): DriveDocOp => ({
  kind: "update",
  target: docElements(document)[at]!,
  element,
});
const remove = (document: GoogleDocument, at: number): DriveDocOp => ({
  kind: "delete",
  target: docElements(document)[at]!,
});

describe("docElements", () => {
  it("reads the mapped kinds and locks or omits the rest", () => {
    const document = googleDoc(
      para("Title", { style: "HEADING_2" }),
      para(["a ", ["bold", { bold: true, link: { url: "https://example.com" } }]]),
      para("one", { bullet: { listId: "bullets", nestingLevel: 1 } }),
      para("two", { bullet: { listId: "numbers" } }),
      para("task", { bullet: { listId: "checks" } }),
      para([{ horizontalRule: {} }]),
      para([{ inlineObjectElement: { inlineObjectId: "img-1" } }]),
      para([{ pageBreak: {} }]),
      para(["ask ", { person: {} }]),
      table([["a", "b"]]),
      para(""),
    );
    const elements = docElements(document);
    assert.deepStrictEqual(
      elements.map((e) => [e.element.kind, e.locked]),
      [
        ["heading", false],
        ["paragraph", false],
        ["bulleted_item", false],
        ["numbered_item", false],
        ["todo_item", false],
        ["divider", false],
        ["image", false],
        ["paragraph", true],
        ["table", false],
        ["paragraph", false],
      ],
    );
    assert.deepStrictEqual(elements[1]!.element, {
      kind: "paragraph",
      runs: [{ text: "a " }, { text: "bold", bold: true, link: "https://example.com" }],
    });
    const cells = elements[8]!;
    assert.deepStrictEqual(cells.cells![0], [
      { startIndex: cells.startIndex + 3, endIndex: cells.startIndex + 5 },
      { startIndex: cells.startIndex + 6, endIndex: cells.startIndex + 8 },
    ]);
  });
});

describe("docRequests", () => {
  it("edits only the changed range and never splits an emoji", () => {
    const document = googleDoc(para("hi 😀 there"), para("keep"));
    const requests = docRequests(document, [update(document, 0, text("hi 😃 there"))]);
    assert.deepStrictEqual(requests.slice(0, 2), [
      { deleteContentRange: { range: { startIndex: 4, endIndex: 6 } } },
      { insertText: { location: { index: 4 }, text: "😃" } },
    ]);
    assert.deepStrictEqual(replay(document, requests), ["hi 😃 there", "keep"]);
  });

  it("emits nothing when the text and styles already match, or the target is locked", () => {
    const document = googleDoc(para("same"), para(["x ", { person: {} }]));
    assert.deepStrictEqual(
      docRequests(document, [update(document, 0, text("same")), remove(document, 1)]),
      [],
    );
  });

  it("changes only the styles that differ on text it keeps", () => {
    const document = googleDoc(para(["one ", ["two", { italic: true }]]));
    const requests = docRequests(document, [
      update(document, 0, {
        kind: "paragraph",
        runs: [{ text: "one " }, { text: "two", italic: true, bold: true }],
      }),
    ]);
    assert.deepStrictEqual(requests, [
      {
        updateTextStyle: {
          range: { startIndex: 5, endIndex: 8 },
          textStyle: { bold: true },
          fields: "bold",
        },
      },
    ]);
  });

  it("applies mixed edits in one batch, including the first and last paragraphs", () => {
    const document = googleDoc(para("first"), para(""), para("middle"), para("last"));
    const end = docElements(document).at(-1)!.endIndex;
    const requests = docRequests(document, [
      { kind: "insert", index: end, element: text("tail 2") },
      { kind: "insert", index: end, element: text("tail 1") },
      remove(document, 2),
      update(document, 0, text("First!")),
      { kind: "insert", index: 1, element: text("top") },
    ]);
    assert.deepStrictEqual(replay(document, requests), [
      "top",
      "First!",
      "",
      "last",
      "tail 1",
      "tail 2",
    ]);
  });

  it("removes trailing paragraphs without deleting the body's last newline", () => {
    const document = googleDoc(para("a"), para("b"), para("c"));
    const requests = docRequests(document, [remove(document, 2), remove(document, 1)]);
    assert.deepStrictEqual(replay(document, requests), ["a"]);
  });

  it("replaces a trailing run in the paragraph Docs has to keep", () => {
    const document = googleDoc(para("a"), para("old"));
    const start = docElements(document)[1]!.startIndex;
    const requests = docRequests(document, [
      remove(document, 1),
      { kind: "insert", index: start, element: text("y") },
      { kind: "insert", index: start, element: text("x") },
    ]);
    assert.deepStrictEqual(replay(document, requests), ["a", "x", "y"]);
  });

  it("nests an inserted list item with a tab that the bullet request consumes", () => {
    const document = googleDoc(para("a"));
    const requests = docRequests(document, [
      {
        kind: "insert",
        index: 1,
        element: { kind: "bulleted_item", depth: 1, runs: [{ text: "sub" }] },
      },
    ]);
    assert.deepStrictEqual(requests[0], {
      insertText: { location: { index: 1 }, text: "\tsub\n" },
    });
    assert.deepStrictEqual(requests.at(-1), {
      createParagraphBullets: {
        range: { startIndex: 1, endIndex: 6 },
        bulletPreset: "BULLET_DISC_CIRCLE_SQUARE",
      },
    });
  });

  it("edits table cells from the last one back and tracks added rows", () => {
    const document = googleDoc(table([["a", "b"]]), para(""));
    const target = docElements(document)[0]!;
    const requests = docRequests(document, [
      update(document, 0, {
        kind: "table",
        headerRow: false,
        rows: [
          [[{ text: "a!" }], [{ text: "b" }]],
          [[{ text: "c" }], [{ text: "d" }]],
        ],
      }),
    ]);
    const start = target.startIndex;
    assert.deepStrictEqual(requests[0], {
      insertTableRow: {
        tableCellLocation: {
          tableStartLocation: { index: start },
          rowIndex: 0,
          columnIndex: 0,
        },
        insertBelow: true,
      },
    });
    // Row 1 is filled while row 0 is still "a", "b" (1 + 3 + 3 units).
    assert.deepStrictEqual(
      requests.flatMap((r) => {
        const insert = (r as Applied).insertText;
        return insert ? [[insert.location.index - start, insert.text]] : [];
      }),
      [
        [12, "d"],
        [10, "c"],
        [4, "!"],
      ],
    );
  });

  it("places new cell text by the empty table's layout", () => {
    const document = googleDoc(para("a"));
    const requests = docRequests(document, [
      {
        kind: "insert",
        index: 3,
        element: { kind: "table", headerRow: false, rows: [[[{ text: "x" }], [{ text: "y" }]]] },
      },
    ]);
    const inserted = requests.flatMap((r) => {
      const insert = (r as Applied).insertText;
      return insert ? [[insert.location.index, insert.text]] : [];
    });
    assert.deepStrictEqual(requests[0], {
      insertTable: { rows: 1, columns: 2, location: { index: 2 } },
    });
    assert.deepStrictEqual(inserted, [
      [8, "y"],
      [6, "x"],
    ]);
  });
});

const block = (
  id: string,
  type: string,
  content: SpaceBlock["content"],
  order: string,
  parentId: string | null = null,
): SpaceBlock => ({
  id: blockId(id),
  parentId: parentId === null ? null : blockId(parentId),
  order,
  version: 1,
  type,
  content,
});
const runs = (value: string, ...marks: Array<string>) => ({
  runs: [{ text: value, marks: marks.map((type) => ({ type, version: 1 })) }],
});

describe("page projection", () => {
  it("keeps nested lists in order and leaves unsupported blocks and their children local", () => {
    const page = pageElements(
      [
        block("p", "paragraph", runs("p"), "b"),
        block("t", "toggle", runs("t"), "c"),
        block("in-toggle", "paragraph", runs("x"), "a", "t"),
        block("li", "bulleted_item", runs("one"), "a"),
        block("sub", "todo_item", { ...runs("two"), checked: true }, "a", "li"),
        block("note", "paragraph", runs("n"), "b", "li"),
        block("hr", "divider", {}, "d"),
      ],
      [],
    );
    assert.deepStrictEqual(
      page.elements.map((e) => e.blockId),
      ["li", "sub", "p"].map(blockId),
    );
    assert.strictEqual(page.elements[1]!.element.kind, "todo_item");
    assert.deepStrictEqual(page.localOnlyBlockIds, ["note", "t", "in-toggle", "hr"].map(blockId));
  });

  it("keeps page-only marks on unchanged text when the Doc rewrites a paragraph", () => {
    const previous = block(
      "p",
      "paragraph",
      {
        runs: [
          { text: "keep", marks: [{ type: "underline", version: 1 }] },
          { text: " old", marks: [] },
        ],
      },
      "a",
    );
    assert.deepStrictEqual(elementBlockContent(text("keep new"), previous)!.content, {
      runs: [
        { text: "keep", marks: [{ type: "underline", version: 1 }] },
        { text: " new", marks: [] },
      ],
    });
  });
});
