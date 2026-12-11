import { describe, expect, it } from "vite-plus/test";
import { TextSelection } from "@tiptap/pm/state";
import { paragraph, setup } from "../test/adapterHarness";
import { tableBlock } from "../test/tableFixtures";

describe("table document", () => {
  it("round-trips rows, empty cells, marks and the header flag as one block", () => {
    const bold = { type: "bold", version: 1 } as const;
    const link = { type: "link", version: 1, href: "https://example.test" } as const;
    const blocks = [
      tableBlock("t", [
        ["Name", "", [{ text: "Link", marks: [bold, link] }]],
        ["a\nb", "", ""],
      ]),
      paragraph("z", "after"),
    ];
    const editor = setup(blocks);
    expect(editor.state.doc.child(0).type.name).toBe("spaceTable");
    expect(editor.state.doc.child(0).childCount).toBe(2);
    expect(editor.blocks()).toEqual(blocks);
    expect(editor.blocks()[0]!.content).toBe(blocks[0]!.content);
    const flat = tableBlock("t", [["x"]], {
      content: { headerRow: false, rows: [[[{ text: "x", marks: [] }]]] },
    });
    expect(setup([flat]).blocks()).toEqual([flat]);
  });

  it("keeps stored content when only the run boundaries differ", () => {
    const split = tableBlock("t", [
      [
        [
          { text: "a", marks: [] },
          { text: "b", marks: [] },
        ],
      ],
    ]);
    const editor = setup([split]);
    expect(editor.blocks()[0]!.content).toBe(split.content);
  });

  it("writes one cell's typing back into that cell only", () => {
    const editor = setup([
      tableBlock("t", [
        ["one", "two"],
        ["three", "four"],
      ]),
    ]);
    // The first row's second cell holds "two" from position 8 to 11.
    editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 11)));
    editor.dispatch(editor.state.tr.insertText("X"));
    expect(editor.blocks()[0]!.content).toEqual({
      headerRow: true,
      rows: [
        [[{ text: "one", marks: [] }], [{ text: "twoX", marks: [] }]],
        [[{ text: "three", marks: [] }], [{ text: "four", marks: [] }]],
      ],
    });
  });

  it("shows a table with an unsupported mark or ragged rows as a read-only block", () => {
    const future = tableBlock("t", [[[{ text: "a", marks: [{ type: "future", version: 3 }] }]]]);
    const ragged = tableBlock("r", [["a", "b"], ["c"]]);
    const editor = setup([future, ragged]);
    expect(editor.state.doc.child(0).type.name).toBe("spaceAtom");
    expect(editor.state.doc.child(1).type.name).toBe("spaceAtom");
    expect(editor.blocks()).toEqual([future, ragged]);
  });
});
