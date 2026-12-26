import type { SpaceBlock } from "@t2code/contracts/spaces";
import { assert, describe, it } from "@effect/vitest";

import type { DriveDocOp, DriveElement, GoogleDocument } from "../types.ts";
import { elementBlockContent, pageElements } from "./blocks.ts";
import { blockId, googleDoc, para, table, type Part } from "./doc.testkit.ts";
import { docElements } from "./fromGoogle.ts";
import { docRequests } from "./requests.ts";
import { pageMutations } from "../Pages.ts";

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
      // Docs moves an insert made inside a grapheme cluster to after it.
      assert.strictEqual(new Intl.Segmenter().segment(body).containing(at)?.index, at);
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

/** `part` as Suggest mode shows it, with its elements at `at` only proposed (-1 is its newline). */
const proposing =
  (part: Part, ...at: ReadonlyArray<number>): Part =>
  (start) => {
    const { paragraph, ...rest } = part(start);
    const elements = paragraph!.elements!;
    const marked = new Set(at.map((index) => elements.at(index)));
    return {
      ...rest,
      paragraph: {
        ...paragraph,
        elements: elements.map((element) =>
          marked.has(element)
            ? { ...element, textRun: { ...element.textRun, suggestedInsertionIds: ["s1"] } }
            : element,
        ),
      },
    };
  };

describe("suggestions", () => {
  const read = (...parts: ReadonlyArray<Part>) =>
    docElements(googleDoc(...parts)).map((item) => [item.element, item.locked]);
  const plain = (value: string) => [text(value), false];
  const held = (value: string) => [text(value), true];
  const bulleted = { bullet: { listId: "bullets" } };

  it("does not end a line where only a suggestion does", () => {
    // Enter and "World" suggested at the end of "Hello", then Enter suggested inside a line.
    assert.deepStrictEqual(
      read(proposing(para("Hello"), -1), proposing(para("World"), 0), para("Next")),
      [held("Hello"), plain("Next")],
    );
    assert.deepStrictEqual(read(proposing(para("Hello "), -1), para("world")), [
      held("Hello world"),
    ]);
    assert.deepStrictEqual(
      read(proposing(para("item", bulleted), -1), para("", bulleted), para("Next")),
      [[{ kind: "bulleted_item", depth: 0, runs: [{ text: "item" }] }, true], plain("Next")],
    );
    // A whole line suggested before another leaves that one as it was.
    assert.deepStrictEqual(read(proposing(para("New"), 0, -1), para("Next")), [plain("Next")]);
    const cell: Part = (start) => {
      const first = proposing(para("Hello"), -1)(start + 3);
      const second = proposing(para("World"), 0)(first.endIndex!);
      return {
        ...table([["x"]])(start),
        table: {
          tableRows: [{ tableCells: [{ startIndex: start + 2, content: [first, second] }] }],
        },
      };
    };
    assert.deepStrictEqual(read(cell)[0], [
      { kind: "table", headerRow: false, rows: [[[{ text: "Hello" }]]] },
      true,
    ]);
  });

  it("writes after a suggested line without touching it", () => {
    const document = googleDoc(proposing(para("Hello"), -1), proposing(para("World"), 0));
    const [hello] = docElements(document);
    const end = document.body.content.at(-1)!.endIndex!;
    assert.strictEqual(hello!.endIndex, end);
    const requests = docRequests(document, [
      { kind: "delete", target: hello! },
      { kind: "insert", index: hello!.endIndex, element: text("New") },
    ]);
    // Before the last newline, so behind everything suggested.
    assert.deepStrictEqual(requests[0], {
      insertText: { location: { index: end - 1 }, text: "\nNew" },
    });
    assert.isFalse(JSON.stringify(requests).includes("deleteContentRange"));
  });

  it("locks a line with a proposed change of style, and never removes that with the line", () => {
    const change = { "suggest.1": {} };
    const restyled: Part = (start) => {
      const { paragraph, ...rest } = para("restyled")(start);
      const elements = paragraph!.elements!.map((element) => ({
        ...element,
        textRun: { ...element.textRun, suggestedTextStyleChanges: change },
      }));
      return { ...rest, paragraph: { ...paragraph, elements } };
    };
    const proposed =
      (field: string): Part =>
      (start) => {
        const { paragraph, ...rest } = para(field)(start);
        return { ...rest, paragraph: { ...paragraph, [field]: change } };
      };
    const cell: Part = (start) => {
      const element = table([["x"]])(start);
      const [row] = element.table!.tableRows!;
      const tableCells = [{ ...row!.tableCells![0]!, suggestedTableCellStyleChanges: change }];
      return { ...element, table: { tableRows: [{ tableCells }] } };
    };
    assert.deepStrictEqual(
      docElements(
        googleDoc(
          restyled,
          proposed("suggestedParagraphStyleChanges"),
          proposed("suggestedBulletChanges"),
          cell,
          para(""),
        ),
      ).map((item) => item.locked),
      [true, true, true, true, false],
    );
    // Its newline holds the proposal, so the line after it is not joined onto it.
    const document = googleDoc(proposed("suggestedParagraphStyleChanges"), para("gone"));
    const { startIndex, endIndex } = docElements(document)[1]!;
    assert.deepStrictEqual(docRequests(document, [remove(document, 1)])[0], {
      deleteContentRange: { range: { startIndex, endIndex: endIndex - 1 } },
    });
  });

  it("keeps a rule whose removal is only suggested", () => {
    const gone = { suggestedDeletionIds: ["s1"] };
    const rule: object = { horizontalRule: gone };
    const struck: Part = (start) => {
      const { paragraph, ...rest } = para([{ horizontalRule: {} }])(start);
      const elements = paragraph!.elements!.map((element) =>
        element.textRun
          ? { ...element, textRun: { ...element.textRun, ...gone } }
          : { ...element, ...rule },
      );
      return { ...rest, paragraph: { ...paragraph, elements } };
    };
    assert.deepStrictEqual(read(struck)[0], [{ kind: "divider" }, true]);
  });
});

describe("lists made with another preset", () => {
  const lettered: GoogleDocument["lists"] = {
    letters: {
      listProperties: {
        nestingLevels: [{ glyphType: "UPPER_ALPHA" }, { glyphType: "ALPHA" }],
      },
    },
  };
  const document = {
    ...googleDoc(para("first", { bullet: { listId: "letters" } }), para("after")),
    lists: lettered,
  };
  const end = docElements(document)[0]!.endIndex;
  const added = (depth: number): DriveDocOp => ({
    kind: "insert",
    index: end,
    element: { kind: "numbered_item", depth, runs: [{ text: "new" }] },
  });

  it("splits an item added at the end from the one before, so it keeps the list", () => {
    const requests = docRequests(document, [added(0)]);
    assert.deepStrictEqual(requests[0], {
      insertText: { location: { index: end - 1 }, text: "\nnew" },
    });
    assert.isFalse(JSON.stringify(requests).includes("ParagraphBullets"));
  });

  it("bullets a sub-item with the list's own preset, which is what joins it", () => {
    assert.deepStrictEqual(docRequests(document, [added(1)]).at(-1), {
      createParagraphBullets: {
        range: { startIndex: end, endIndex: end + "\tnew\n".length },
        bulletPreset: "NUMBERED_UPPERALPHA_ALPHA_ROMAN",
      },
    });
  });
});

describe("what the page cannot hold", () => {
  it("shows what a chip says, and never writes its line", () => {
    const document = googleDoc(
      para([
        "Due ",
        { dateElement: { dateElementProperties: { displayText: "Jan 5" } } },
        " owner ",
        { person: { personProperties: { email: "ann@example.com" } } },
      ]),
      para([
        {
          richLink: {
            richLinkProperties: { title: "Plan", uri: "https://docs.google.com/document/d/x" },
          },
        },
      ]),
      para("after"),
    );
    assert.deepStrictEqual(
      docElements(document)
        .slice(0, 2)
        .map((item) => [item.element, item.locked]),
      [
        [text("Due Jan 5 owner ann@example.com"), true],
        [
          {
            kind: "paragraph",
            runs: [{ text: "Plan", link: "https://docs.google.com/document/d/x" }],
          },
          true,
        ],
      ],
    );
  });

  it("never writes a line whose link the page cannot hold", () => {
    const links = [
      { heading: { id: "h.1", tabId: "t.0" } },
      { bookmark: { id: "id.1", tabId: "t.0" } },
      { tabId: "t.1" },
      { headingId: "h.1" },
      { url: "ftp://example.com/file" },
    ];
    const elements = docElements(
      googleDoc(
        ...links.map((link) => para(["see ", ["there", { link }]])),
        table([["x"]]),
        para(["mail ", ["us", { link: { url: "mailto:a@example.com" } }]]),
      ),
    );
    assert.deepStrictEqual(
      elements.map((item) => item.locked),
      [true, true, true, true, true, false, false],
    );
    const inCell: Part = (start) => {
      const element = table([["x"]])(start);
      const run = element.table!.tableRows![0]!.tableCells![0]!.content![0]!;
      const [text] = run.paragraph!.elements!;
      Object.assign(text!.textRun!, { textStyle: { link: links[0] } });
      return element;
    };
    assert.isTrue(docElements(googleDoc(inCell, para("")))[0]!.locked);
  });

  it("marks a merged or oversized table and an oversized paragraph, instead of dropping them", () => {
    const merged = (start: number) => {
      const element = table([["a", "b"]])(start);
      const [row] = element.table!.tableRows!;
      const [first, second] = row!.tableCells!;
      return {
        ...element,
        table: {
          tableRows: [{ tableCells: [{ ...first, tableCellStyle: { columnSpan: 2 } }, second!] }],
        },
      };
    };
    const big = "x".repeat(400);
    const elements = docElements(
      googleDoc(
        merged,
        table(Array.from({ length: 100 }, () => [big])),
        para("y".repeat(40_000)),
        para("fine"),
      ),
    );
    assert.deepStrictEqual(
      elements.map((e) => [e.element.kind, e.opaque === true]),
      [
        ["table", true],
        ["table", true],
        ["paragraph", true],
        ["paragraph", false],
      ],
    );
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
    const hindi = googleDoc(para("मी"), para("क"));
    const widened = docRequests(hindi, [
      update(hindi, 0, text("मरी")),
      update(hindi, 1, text("की")),
    ]);
    assert.deepStrictEqual(replay(hindi, widened), ["मरी", "की"]);
  });

  it("leaves out suggested rows, images and rules, and writes no table that has them", () => {
    const suggested = { suggestedInsertionIds: ["s1"] };
    const rows: ReturnType<typeof table> = (start) => {
      const element = table([["kept"], ["proposed"]])(start);
      const [first, second] = element.table!.tableRows!;
      return { ...element, table: { tableRows: [first!, { ...second!, ...suggested }] } };
    };
    const elements = docElements(
      googleDoc(
        rows,
        para([{ inlineObjectElement: { inlineObjectId: "img-1", ...suggested } }]),
        para([{ horizontalRule: suggested }]),
      ),
    );
    assert.deepStrictEqual(
      elements.map((item) => [item.element, item.locked]),
      [
        [{ kind: "table", headerRow: false, rows: [[[{ text: "kept" }]]] }, true],
        [{ kind: "paragraph", runs: [] }, true],
        [{ kind: "paragraph", runs: [] }, true],
      ],
    );
    assert.isTrue(elements.at(-1)!.filler);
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

  it("bullets neighbouring new items at once, and leaves one added to a list in it", () => {
    const item = (value: string): DriveElement => ({
      kind: "numbered_item",
      depth: 0,
      runs: [{ text: value }],
    });
    const bullets = (document: GoogleDocument, ops: ReadonlyArray<DriveDocOp>) =>
      docRequests(document, ops).flatMap((request) => {
        const made = (request as { createParagraphBullets?: { range: object } })
          .createParagraphBullets;
        return made ? [made.range] : [];
      });
    const intro = googleDoc(para("intro"));
    const end = docElements(intro)[0]!.endIndex;
    assert.deepStrictEqual(
      bullets(
        intro,
        ["three", "two", "one"].map((value) => ({
          kind: "insert",
          index: end,
          element: item(value),
        })),
      ),
      [{ startIndex: end, endIndex: end + "one\ntwo\nthree\n".length }],
    );
    const listed = googleDoc(para("first", { bullet: { listId: "numbers" } }));
    assert.deepStrictEqual(
      bullets(listed, [{ kind: "insert", index: 1, element: item("above") }]),
      [],
    );
  });

  it("removes a link without letting Docs reset the text's other styles", () => {
    const link = { url: "https://example.com" };
    const document = googleDoc(para([["linked", { bold: true, link }]]));
    const requests = docRequests(document, [
      update(document, 0, { kind: "paragraph", runs: [{ text: "linked", bold: true }] }),
    ]);
    assert.deepStrictEqual(requests.at(-1), {
      updateTextStyle: {
        range: { startIndex: 1, endIndex: 7 },
        textStyle: { bold: true },
        fields: "bold,italic,strikethrough,link",
      },
    });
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

  it("adds and drops table columns where they are, rewriting no other cell", () => {
    const document = googleDoc(
      table([
        ["Name", "Owner", "Status"],
        ["a", "ann", "late"],
      ]),
      para(""),
    );
    const start = docElements(document)[0]!.startIndex;
    const rows = (...values: ReadonlyArray<ReadonlyArray<string>>): DriveElement => ({
      kind: "table",
      headerRow: false,
      rows: values.map((row) => row.map((value) => (value ? [{ text: value }] : []))),
    });
    const column = (columnIndex: number) => ({
      tableCellLocation: { tableStartLocation: { index: start }, rowIndex: 0, columnIndex },
    });
    assert.deepStrictEqual(
      docRequests(document, [update(document, 0, rows(["Owner", "Status"], ["ann", "late"]))]),
      [{ deleteTableColumn: column(0) }],
    );
    assert.deepStrictEqual(
      docRequests(document, [
        update(document, 0, rows(["", "Name", "Owner", "Status"], ["", "a", "ann", "late"])),
      ]),
      [{ insertTableColumn: { ...column(0), insertRight: false } }],
    );
    // A column dropped while a row is added still takes the right one.
    const both = docRequests(document, [
      update(document, 0, rows(["Owner", "Status"], ["ann", "late"], ["bo", "new"])),
    ]);
    assert.deepStrictEqual(both[1], { deleteTableColumn: column(0) });
    assert.deepStrictEqual(
      both.flatMap((r) => (r as Applied).insertText?.text ?? []),
      ["new", "bo"],
    );
    assert.isFalse(JSON.stringify(both).includes("deleteContentRange"));
  });

  it("never removes the newline of a paragraph that anchors a floating image", () => {
    for (const caption of [[], ["Figure"]]) {
      const anchor: Part = (start) => {
        const element = para(caption)(start);
        return {
          ...element,
          paragraph: { ...element.paragraph!, positionedObjectIds: ["float-1"] },
        };
      };
      const document = googleDoc(para("Intro"), anchor, para("Last"));
      const last = docElements(document).at(-1)!;
      assert.deepStrictEqual(docRequests(document, [{ kind: "delete", target: last }]), [
        {
          deleteContentRange: {
            range: { startIndex: last.startIndex, endIndex: last.endIndex - 1 },
          },
        },
      ]);
    }
  });

  it("keeps the newline Docs needs before a section break or table of contents", () => {
    for (const sealed of [{ sectionBreak: {} }, { tableOfContents: {} }]) {
      const following: Part = (start) => ({ startIndex: start, endIndex: start + 1, ...sealed });
      const document = googleDoc(para("Alpha"), para("Bravo"), following, para("Charlie"));
      const { startIndex, endIndex } = docElements(document)[1]!;
      assert.deepStrictEqual(docRequests(document, [remove(document, 1)]), [
        { deleteContentRange: { range: { startIndex: startIndex - 1, endIndex: endIndex - 1 } } },
      ]);
      assert.deepStrictEqual(
        docRequests(document, [{ kind: "insert", index: endIndex, element: text("New") }])[0],
        { insertText: { location: { index: endIndex - 1 }, text: "\nNew" } },
      );
    }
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
    const blocks = [
      block("p", "paragraph", runs("p"), "b"),
      block("t", "toggle", runs("t"), "c"),
      block("in-toggle", "paragraph", runs("x"), "a", "t"),
      block("li", "bulleted_item", runs("one"), "a"),
      block("sub", "todo_item", { ...runs("two"), checked: true }, "a", "li"),
      block("note", "paragraph", runs("n"), "b", "li"),
      block("hr", "divider", {}, "d"),
    ];
    const page = pageElements(blocks, []);
    assert.deepStrictEqual(
      page.elements.map((e) => e.blockId),
      ["li", "sub", "p"].map(blockId),
    );
    assert.strictEqual(page.elements[1]!.element.kind, "todo_item");
    assert.deepStrictEqual(page.localOnlyBlockIds, ["note", "t", "in-toggle", "hr"].map(blockId));
    // Only nesting holds a synced line in the Doc; one retyped to a page-only kind leaves it.
    const was = ["li", "note", "t"].map((id) => ({
      blockId: blockId(id),
      element: text(id),
      hash: "",
    }));
    assert.deepStrictEqual(
      pageElements(blocks, was).elements.flatMap((e) => (e.held ? [e.blockId] : [])),
      [blockId("note")],
    );
  });

  it("keeps a cell's page-only marks when the Doc inserts a row above it", () => {
    const underlined = [{ text: "kept", marks: [{ type: "underline", version: 1 }] }];
    const previous = block("t", "table", { headerRow: false, rows: [[underlined]] }, "a");
    const next = elementBlockContent(
      { kind: "table", headerRow: false, rows: [[[{ text: "new" }]], [[{ text: "kept" }]]] },
      previous,
    );
    assert.deepStrictEqual((next!.content as { rows: ReadonlyArray<unknown> }).rows[1], [
      underlined,
    ]);
  });

  it("nests an item indented in the Doc past a block only the page has", () => {
    const blocks = [
      block("one", "bulleted_item", runs("One"), "1".repeat(32)),
      block("code", "code", { language: "ts", runs: [] }, "2".repeat(32)),
      block("two", "bulleted_item", runs("Two"), "3".repeat(32)),
    ];
    const mutations = pageMutations({
      blocks,
      synced: pageElements(blocks, []).elements,
      ops: [
        {
          kind: "update",
          blockId: blockId("two"),
          element: { kind: "bulleted_item", depth: 1, runs: [{ text: "Two" }] },
        },
      ],
      body: (_, element, previous) => elementBlockContent(element, previous),
    });
    const after = new Map(blocks.map((item) => [item.id, item]));
    for (const mutation of mutations)
      if (mutation.kind !== "delete") after.set(mutation.block.id, mutation.block);
    assert.deepStrictEqual(
      pageElements([...after.values()], []).elements.map((e) => [
        e.blockId,
        (e.element as { depth: number }).depth,
      ]),
      [
        [blockId("one"), 0],
        [blockId("two"), 1],
      ],
    );
    const code = after.get(blockId("code"))!;
    assert.strictEqual(code.parentId, blockId("one"));
    assert.isTrue(code.order < after.get(blockId("two"))!.order);
  });

  it("marks a synced block the Doc now holds in a form the page cannot", () => {
    const blocks = [block("p", "paragraph", runs("p"), "a")];
    const entry = { blockId: blockId("p"), element: text("p"), hash: "" };
    assert.deepStrictEqual(pageElements(blocks, [entry]).localOnlyBlockIds, []);
    const marked = pageElements(blocks, [{ ...entry, opaque: true }]);
    assert.deepStrictEqual(marked.localOnlyBlockIds, [blockId("p")]);
    // Still offered to the merge, which keeps the two matched.
    assert.strictEqual(marked.elements.length, 1);
  });

  it("keeps marks on the text between two edits", () => {
    const marked = (first: string, last: string) => [
      { text: `${first}alk to `, marks: [] },
      { text: "@Roadmap", marks: [{ type: "page_mention", version: 1 }] },
      { text: ` on friday${last}`, marks: [] },
    ];
    const previous = block("p", "paragraph", { runs: marked("t", "") }, "a");
    const next = elementBlockContent(text("Talk to @Roadmap on friday."), previous)!;
    assert.deepStrictEqual(
      (
        next.content as { runs: ReadonlyArray<{ text: string; marks: ReadonlyArray<unknown> }> }
      ).runs.filter((run) => run.marks.length > 0),
      [marked("T", ".")[1]!],
    );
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
