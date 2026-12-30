import { Editor, getSchemaByResolvedExtensions, Node, resolveExtensions } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TaskList } from "@tiptap/extension-task-list";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { insertInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { collapseExpandedComposerCursor, pastedPathQueryLength } from "./composer-logic";

import {
  buildDocJson,
  buildTiptapContent,
  caretTakesMarksBefore,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  ComposerBoldExtension,
  ComposerCodeExtension,
  ComposerItalicExtension,
  ComposerStrikeExtension,
  ComposerTaskItemExtension,
  endsWithDividerOrClosedCodeBlock,
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
  serializeSelection,
  skillChipReplacements,
  stepCaretAcrossStyledEdge,
  surroundSelectionWithMark,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";

function stubAtom(name: string, attrs: Record<string, { default: unknown }>) {
  return Node.create({
    name,
    group: "inline",
    inline: true,
    atom: true,
    addAttributes: () => attrs,
  });
}

const schema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      code: false,
    }),
    ComposerCodeExtension,
    stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
    stubAtom("composer-skill", {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    }),
    stubAtom("composer-model", {
      instanceId: { default: "" },
      model: { default: "" },
      source: { default: "" },
    }),
    stubAtom("composer-citation", {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    }),
    stubAtom("composer-context-reference", {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    }),
    TaskList,
    ComposerTaskItemExtension,
    ComposerCodeBlockExtension,
    ...ComposerListExtensions,
    ...ComposerBlockExtensions,
  ]),
);

function roundTrip(value: string) {
  const json = buildDocJson(value, (name) => ({ label: name, description: null }));
  const doc = ProseMirrorNode.fromJSON(schema, json);
  // `insertContent` validates every node against the schema; `fromJSON` does not.
  doc.check();
  return serializeEditorDoc(doc);
}

describe("editable math source", () => {
  it.each(["Area $x_i^2$ after"])("keeps TeX editable and round trips its source: %s", (source) => {
    const map = roundTrip(source);
    expect(map.value).toBe(source);
    expect(map.runs.some((run) => run.nodeName === "composer-math")).toBe(false);
    const doc = schema.nodeFromJSON(
      buildDocJson(source, (name) => ({ label: name, description: null })),
    );
    expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(source);
  });
});

// Plain mode: the same engine with the mark extensions off. Markers stay
// literal characters and task lines stay paragraphs.
const plainSchema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      bold: false,
      italic: false,
      strike: false,
      code: false,
    }),
    stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
    stubAtom("composer-skill", {
      skillName: { default: "" },
      skillLabel: { default: "" },
      skillDescription: { default: null },
    }),
    stubAtom("composer-model", {
      instanceId: { default: "" },
      model: { default: "" },
      source: { default: "" },
    }),
    stubAtom("composer-citation", {
      citation: { default: null },
      source: { default: "" },
      citeKey: { default: "" },
    }),
    stubAtom("composer-context-reference", {
      kind: { default: "" },
      contextId: { default: "" },
      label: { default: "" },
      source: { default: "" },
    }),
    TaskList,
    ComposerTaskItemExtension,
  ]),
);

function roundTripPlain(value: string) {
  const json = buildDocJson(value, (name) => ({ label: name, description: null }), {
    styling: false,
  });
  const doc = ProseMirrorNode.fromJSON(plainSchema, json);
  return serializeEditorDoc(doc);
}

describe("literal editor answers", () => {
  const makeDoc = (value: string) =>
    ProseMirrorNode.fromJSON(
      plainSchema,
      buildDocJson(value, (name) => ({ label: name, description: null }), {
        literalText: true,
      }),
    );

  it.each(["  - [X] done\n\n**keep** €my-skill @README.md  \n"])(
    "preserves the complete answer through selection and serialization",
    (value) => {
      const doc = makeDoc(value);
      doc.check();
      const serialized = serializeEditorDoc(doc);
      expect(serialized.value).toBe(value);
      expect(serialized.contextIds).toEqual([]);
      expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(value);
      for (let offset = 0; offset <= value.length; offset += 1) {
        expect(
          collapseExpandedComposerCursor(value, flatToMarkdown(serialized, offset), true),
        ).toBe(offset);
      }
    },
  );
});

describe("composer rich text document model", () => {
  it("maps cursors from the serialized doc's own context references", () => {
    const chip = (id: string) => `[${id}](t3-context://v1/thread/${id})`;
    const source = [
      `Intro ${chip("a")} @src/a.ts $skill`,
      "```ts",
      `const link = "${chip("in-fence")}";`,
      "```",
      `Between ${chip("b")} ${chip("a")} [${chip("c")}]`,
      "~~~",
      "still code",
      "~~~",
      `After ${chip("d")}`,
      "```",
      `unfinished ${chip("e")}`,
    ].join("\n");
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(source, (name) => ({ label: name, description: null })),
    );
    const map = serializeEditorDoc(doc);
    expect(map.contextReferences).toEqual(collectComposerContextReferences(map.value));
    expect(map.contextIds).toEqual(["a", "b", "c", "d", "e"]);
    for (let offset = 0; offset <= map.value.length; offset += 1) {
      expect(collapseExpandedComposerCursor(map.value, offset, false, map.contextReferences)).toBe(
        collapseExpandedComposerCursor(map.value, offset),
      );
    }
  });

  it("rebases reused marked runs and chips when editing preceding text", () => {
    const source = "First line\n> **review** $check and *iterative* notes\n\nNext line";
    const docFrom = (value: string) =>
      ProseMirrorNode.fromJSON(
        schema,
        buildDocJson(value, (name) => ({ label: name, description: null })),
      );
    const doc = docFrom(source);
    serializeEditorDoc(doc);
    const editor = EditorState.create({ schema, doc });
    const changed = editor.apply(editor.tr.insertText("Extra ", 1)).doc;
    expect(changed.child(1)).toBe(doc.child(1));
    expect(serializeEditorDoc(changed)).toEqual(serializeEditorDoc(docFrom("Extra " + source)));
  });

  it("rebuilds every skill chip when one sits inside italic or strikethrough", () => {
    for (const value of [
      "Plain $review ok, italic *$review is new*, strike $review end",
      "Plain $review ok, italic $review is new, strike ~~$review~~ end",
    ]) {
      const map = roundTrip(value);
      expect(map.value).toBe(value);
      expect(map.runs.filter((run) => run.nodeName === "composer-skill")).toHaveLength(3);
    }
  });

  it.each(["€"])("canonicalizes %s skill aliases while preserving amounts", (prefix) => {
    const value = `Use ${prefix}my-skill for ${prefix}20 please`;
    const expected = `Use $my-skill for ${prefix}20 please`;
    expect(roundTrip(value).value).toBe(expected);
    expect(roundTripPlain(value).value).toBe(expected);
  });

  it.each([
    "plain text",
    "hello **bold** world",
    "a *italic* word and `code` here",
    "struck ~~out~~ now",
    "**a `code` c**",
    "line one\nline two",
    "trailing newline\n",
    "1. foo\n2. asdf\n",
    "- [x] done\n- [ ] next",
    "- [ ] parent\n  - [ ] child\n  - [ ] sibling\n- [ ] uncle",
    "para\n- [ ] task\n\npara",
    '@"docs/My File.md" and $my-skill please',
    "snake_case stays literal",
    "@@ -20,3 +20,3 @@\n function cn() {\n-  return a;\n+  return b;\n }",
    "@@ -1,5 +1,5 @@\n import a;\n\n function f() {\n-  return a;\n+  return b;\n }",
    "**bold** then @README.md then *italic*",
  ])("round-trips %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it.each(["text\n\n", "para\n- [ ] task\npara", "**before @README.md after**"])(
    "maps editable positions in %s",
    (value) => {
      const doc = ProseMirrorNode.fromJSON(
        schema,
        buildDocJson(value, (name) => ({ label: name, description: null })),
      );
      const map = serializeEditorDoc(doc);
      for (let flat = 0; flat <= map.docLength; flat += 1) {
        const position = flatToPm(map, flat);
        expect(doc.resolve(position).parent.isTextblock).toBe(true);
        expect(pmToFlat(map, position)).toBe(flat);
        expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      }
    },
  );

  it.each([
    { parts: [{ text: "hello ", marks: ["bold"] }], expected: "**hello** " },
    { parts: [{ text: " hello ", marks: ["code"] }], expected: "` hello `" },
  ])("keeps boundary whitespace outside emphasis in $expected", ({ parts, expected }) => {
    const doc = schema.node("doc", null, [
      schema.node(
        "paragraph",
        null,
        parts.map(({ text, marks }) =>
          schema.text(
            text,
            marks.map((name) => schema.mark(name)),
          ),
        ),
      ),
    ]);
    const map = serializeEditorDoc(doc);
    expect(map.value).toBe(expected);
    const rebuilt = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(map.value, (name) => ({ label: name, description: null })),
    );
    expect(rebuilt.textContent).toBe(doc.textContent);
    expect(serializeEditorDoc(rebuilt).value).toBe(map.value);
    for (let flat = 0; flat <= map.docLength; flat += 1) {
      expect(pmToFlat(map, flatToPm(map, flat))).toBe(flat);
      expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      if (flat < map.docLength && !/\s/.test(doc.textContent[flat]!)) {
        expect(rebuilt.resolve(flat + 1).nodeAfter!.marks.map((mark) => mark.type.name)).toEqual(
          doc.resolve(flat + 1).nodeAfter!.marks.map((mark) => mark.type.name),
        );
      }
    }
  });

  it.each([
    "hello **bold** stays literal",
    "- [ ] stays a paragraph",
    "**bold** then @README.md then *italic*",
  ])("round-trips %s byte-identically in plain mode", (value) => {
    expect(roundTripPlain(value).value).toBe(value);
  });

  it.each([
    "- one\n- two",
    "* star\n* star two",
    "1. first\n2. second",
    "3. starts at three\n4. four",
    "- parent\n  - child\n  - sibling\n- uncle",
    "1. ordered\n   - bullet child\n2. next",
    "- [ ] task\n- bullet after",
    "para\n- item\n\npara",
    "para\n\n\n2. after an extra blank",
    "- item\n\n- after a blank",
    "- item one\n```ts\ncode\n```\n- item two",
  ])("round-trips the list %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it("keeps a ten-digit number at line start as a paragraph, not an ordered list", () => {
    const json = buildDocJson("1234567890. call me", () => null);
    expect(json.content?.[0]?.type).toBe("paragraph");
  });

  it.each([
    "> line one\n> line two",
    "> **bold** and @README.md inside",
    "before\n> quoted",
    "> quoted\n\ncomment",
  ])("round-trips the quote %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  describe("a paragraph after a quote", () => {
    const paragraph = (text?: string) => ({
      type: "paragraph",
      ...(text ? { content: [{ type: "text", text }] } : {}),
    });
    const quote = (...lines: string[]) => ({
      type: "blockquote",
      attrs: { prefix: "> " },
      content: lines.map((line) => paragraph(line)),
    });
    const serialize = (...content: object[]) => {
      const doc = ProseMirrorNode.fromJSON(schema, { type: "doc", content });
      doc.check();
      return { doc, map: serializeEditorDoc(doc) };
    };

    it("is written after a blank line, or Markdown folds it into the quote", () => {
      expect(serialize(quote("quoted"), paragraph("Comment to it")).map.value).toBe(
        "> quoted\n\nComment to it",
      );
      expect(serialize(quote("a", "b"), paragraph("comment")).map.value).toBe(
        "> a\n> b\n\ncomment",
      );
    });

    it("keeps every offset mapped through the blank line", () => {
      const { doc, map } = serialize(quote("quoted"), paragraph("Comment"));
      for (let flat = 0; flat <= map.docLength; flat += 1) {
        expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      }
      // The caret on the end of the quote stays on it, and the blank line is
      // not a place to type: it clamps to the start of the comment.
      expect(flatToMarkdown(map, "quoted".length)).toBe("> quoted".length);
      expect(markdownToFlat(map, "> quoted\n".length)).toBe("quoted".length + 1);
      expect(flatToMarkdown(map, "quoted".length + 1)).toBe("> quoted\n\n".length);
      expect(flatToPm(map, "quoted".length + 1)).toBe(doc.child(0).nodeSize + 1);
    });
  });

  it("resumes Markdown list separation immediately after a unified diff hunk", () => {
    const hunk = "@@ -1 +1 @@\n-  before\n+  after";
    expect(roundTrip(hunk + "\n- item\nprose").value).toBe(hunk + "\n- item\n\nprose");
  });

  it.each([
    ["with room for it", "@@ -1,9 +1,9 @@\n fn\n\n- item\n- next", "bulletList"],
    ["with no old lines", "@@ -0,0 +1,5 @@\n+foo\n\n- item\n- next", "bulletList"],
    ["straddling the old range", "@@ -1,3 +1,5 @@\n fn\n\n- [ ] run\n- [ ] update", "taskList"],
  ])("reads a list below a cut-off hunk %s", (_kind, value, type) => {
    const { content } = buildDocJson(value, () => ({ label: "", description: null }));
    expect(content.at(-1)).toMatchObject({ type, content: [{}, {}] });
  });

  describe("a paragraph after a list", () => {
    const skillLabelFor = (name: string) => ({ label: name, description: null });
    it.each([
      ["a numbered list", "1. a\n2. b\n3. c", 0],
      ["a task list", "- [ ] a", 0],
    ])(
      "is written after a blank line after %s, or Markdown folds it into the last item",
      (_kind, list, emptyLines) => {
        const listJson = buildDocJson(list, skillLabelFor);
        const doc = ProseMirrorNode.fromJSON(schema, {
          type: "doc",
          content: [
            ...listJson.content,
            ...Array.from({ length: emptyLines }, () => ({ type: "paragraph" })),
            { type: "paragraph", content: [{ type: "text", text: "d" }] },
          ],
        });
        doc.check();
        expect(doc.childCount).toBe(2 + emptyLines);
        const { value } = serializeEditorDoc(doc);
        expect(value).toBe(`${list}\n\n${"\n".repeat(emptyLines)}d`);
        const reopened = ProseMirrorNode.fromJSON(schema, buildDocJson(value, skillLabelFor));
        expect(reopened.toJSON()).toEqual(doc.toJSON());
      },
    );
  });

  it.each(["---", "text\n***\nmore"])(
    "round-trips the rule %s through a real ProseMirror document",
    (value) => {
      expect(roundTrip(value).value).toBe(value);
    },
  );

  describe("a dash rule after a paragraph", () => {
    const skillLabelFor = (name: string) => ({ label: name, description: null });

    it.each([
      ["---", 0, "hello\n\n---"],
      ["---", 1, "hello\n\n\n---"],
      ["---", 2, "hello\n\n\n\n---"],
      ["---- ", 0, "hello\n\n---- "],
      ["***", 0, "hello\n***"],
      ["***", 1, "hello\n\n***"],
      ["___", 0, "hello\n___"],
      ["___", 1, "hello\n\n___"],
      ["- - -", 0, "hello\n- - -"],
      ["- - -", 1, "hello\n\n- - -"],
    ])(
      "preserves %j with %i empty lines across rebuilds",
      (source, emptyLines, expectedMarkdown) => {
        const doc = ProseMirrorNode.fromJSON(schema, {
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "hello" }] },
            ...Array.from({ length: emptyLines }, () => ({ type: "paragraph" })),
            { type: "horizontalRule", attrs: { source } },
            { type: "paragraph" },
          ],
        });
        doc.check();
        const map = serializeEditorDoc(doc);
        expect(map.value).toBe(expectedMarkdown);
        const reopened = ProseMirrorNode.fromJSON(schema, buildDocJson(map.value, skillLabelFor));
        expect(reopened.toJSON()).toEqual(doc.toJSON());
        expect(serializeEditorDoc(reopened).value).toBe(expectedMarkdown);
        for (let flat = 0; flat <= map.docLength; flat += 1) {
          expect(pmToFlat(map, flatToPm(map, flat))).toBe(flat);
          expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
        }
      },
    );

    it("keeps an intentional empty line above --- aligned when inserting a chip on it", () => {
      const doc = ProseMirrorNode.fromJSON(schema, {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "hello" }] },
          { type: "paragraph" },
          { type: "horizontalRule", attrs: { source: "---" } },
          { type: "paragraph" },
        ],
      });
      const map = serializeEditorDoc(doc);
      const emptyLinePos = doc.child(0).nodeSize + 1;
      const caret = flatToMarkdown(map, pmToFlat(map, emptyLinePos));
      const { prompt } = insertInlineContextReference(map.value, caret, {
        kind: "image",
        contextId: "image_1",
        label: "shot.png",
      });
      const blocks = buildDocJson(prompt, skillLabelFor).content.map((node) => node.type);
      expect(blocks).toEqual(["paragraph", "paragraph", "horizontalRule", "paragraph"]);
    });

    it.each(["# Heading\n\n---", "> quote\n\n---", "- item\n\n---", "\n---"])(
      "preserves a blank line before --- after non-prose %j",
      (value) => {
        const reopened = ProseMirrorNode.fromJSON(schema, buildDocJson(value, skillLabelFor));
        expect(serializeEditorDoc(reopened).value).toBe(value);
        expect(reopened.content.child(reopened.childCount - 3).type.name).toBe("paragraph");
        expect(reopened.content.child(reopened.childCount - 3).content.size).toBe(0);
      },
    );
  });

  it("keeps a rule when a chip is inserted on the empty line below it", () => {
    const skillLabelFor = (name: string) => ({ label: name, description: null });
    const doc = ProseMirrorNode.fromJSON(schema, buildDocJson("---", skillLabelFor));
    const map = serializeEditorDoc(doc);
    const caret = flatToMarkdown(map, pmToFlat(map, TextSelection.atEnd(doc).from));
    const { prompt } = insertInlineContextReference(map.value, caret, {
      kind: "image",
      contextId: "image_1",
      label: "shot.png",
    });
    const blocks = buildDocJson(prompt, skillLabelFor).content.map((node) => node.type);
    expect(blocks).toEqual(["horizontalRule", "paragraph"]);
  });

  it.each([
    ["a divider", "text\n---", true],
    ["a closed code block", "```ts\nx\n```", true],
    ["a deleted line in a diff", "@@ -1 +1 @@\n---", false],
    ["an indented fence, which is code", "```ts\nx\n  ```", false],
    ["an opening fence", "text\n```", false],
  ])("knows whether text appended after %s needs a new line", (_ending, value, expected) => {
    expect(endsWithDividerOrClosedCodeBlock(value)).toBe(expected);
  });

  it.each([
    "# Heading",
    "#1234 is a pull request, not a heading",
    "text\n# Heading\ntext",
    "# Heading\n- item\n> quote\n---",
  ])("round-trips the heading %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it.each([
    "```ts\nconst a = 1;\n```",
    "before\n```ts\nconst a = 1;\n```\nafter",
    "```ts\n  indented\n    deeper\n```",
    "~~~py\ncode\n~~~",
    "````\n```\n````",
    "```ts\ncode without a closing fence",
    "```ts\n**not bold** and @README.md stay literal\n```",
  ])("round-trips the fenced block %s", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it("builds math fences as code blocks", () => {
    const value = "before\n```math\nx + y\n```\n\n~~~math\na + b\n~~~";
    const content = buildDocJson(value, () => ({ label: "", description: null })).content;
    expect(content.filter((node) => node.type === "codeBlock").map((node) => node.content)).toEqual(
      [[{ type: "text", text: "x + y" }], [{ type: "text", text: "a + b" }]],
    );
    expect(roundTrip(value).value).toBe(value);
  });

  it("writes code holding a closing fence inside a longer fence", () => {
    const doc = ProseMirrorNode.fromJSON(schema, {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { fence: "```", close: "\n```" },
          content: [{ type: "text", text: "initial\n```\nsecret" }],
        },
      ],
    });
    const stored = serializeEditorDoc(doc).value;
    expect(stored).toBe("````\ninitial\n```\nsecret\n````");
    expect(buildDocJson(stored, () => ({ label: "", description: null })).content).toHaveLength(1);
    expect(roundTrip(stored).value).toBe(stored);
  });

  it("keeps a chip's source in a fence as literal text", () => {
    const value = "```\nsee @b.md and $babysit now model:codex/gpt-6.1 ok\n```\nafter";
    const known = () => ({ label: "Babysit", description: null });
    const anyModel = () => true;
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, known, { isKnownModel: anyModel }),
    );
    const map = serializeEditorDoc(doc);
    expect(map.value).toBe(value);
    expect(map.runs.filter((run) => run.kind === "token")).toEqual([]);
    for (let flat = 0; flat <= map.docLength; flat += 1) {
      expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
    }
    // Reconciling against the provider's skills and models leaves the code alone too.
    expect(skillChipReplacements(doc, known, anyModel)).toEqual([]);
  });
});

describe("serializeSelection", () => {
  function copy(value: string, first: string, last: string) {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, (name) => ({ label: name, description: null })),
    );
    let from = -1;
    let to = -1;
    doc.descendants((node, pos) => {
      if (!node.isText) return true;
      const text = node.text ?? "";
      if (from < 0 && text.includes(first)) from = pos + text.indexOf(first);
      if (text.includes(last)) to = pos + text.lastIndexOf(last) + last.length;
      return false;
    });
    return serializeSelection(doc, from, to);
  }

  it("keeps the markers of the list items it spans", () => {
    expect(copy("- one\n- two\n- three", "one", "two")).toBe("- one\n- two");
    expect(copy("3) one\n4) two", "one", "two")).toBe("3) one\n4) two");
    expect(copy("- [ ] one\n- [x] two", "one", "two")).toBe("- [ ] one\n- [x] two");
  });

  it.each([
    ["- one\n  - two\n    - three\n  - four\n- five", "three", "    - three\n  - four\n- five"],
    ["- [x] one\n  - [ ] two\n- [ ] five", "two", "  - [ ] two\n- [ ] five"],
  ])("omits the marker of a parent item whose text is not selected: %j", (value, first, copied) => {
    expect(copy(value, first, "five")).toBe(copied);
  });

  it.each([
    ["> Alpha\n\nBravo", "\n\nBravo"],
    ["- [x] Alpha\n- [ ] Bravo", "\n- [ ] Bravo"],
    ["- Alpha\n  - Bravo", "\n  - Bravo"],
  ])(
    "copies no marker of a block whose text ends where the selection starts: %j",
    (value, copied) => {
      const doc = ProseMirrorNode.fromJSON(
        schema,
        buildDocJson(value, (name) => ({ label: name, description: null })),
      );
      let from = -1;
      doc.descendants((node, pos) => {
        if (node.isText && node.text === "Alpha") from = pos + node.nodeSize;
      });
      expect(serializeSelection(doc, from, doc.content.size - 1)).toBe(copied);
    },
  );
});

describe("model mention chips", () => {
  const skillLabelFor = (name: string) => ({ label: name, description: null });
  const isCodexModel = (instanceId: string, model: string) =>
    instanceId === "codex" && model === "gpt-6.1";
  const modelAttrs = (doc: ProseMirrorNode) => {
    const attrs: unknown[] = [];
    doc.descendants((node) => {
      if (node.type.name === "composer-model") attrs.push(node.attrs);
    });
    return attrs;
  };
  const chip = { instanceId: "codex", model: "gpt-6.1", source: "model:codex/gpt-6.1" };

  it.each([
    ["Ask model:codex/gpt-6.1 now", [chip]],
    // Still being typed: `gpt-6` must not chip on the way to `gpt-6.1`.
    ["Ask model:codex/gpt-6.1", []],
  ])("chips only a known reference followed by whitespace: %s", (value, expected) => {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, skillLabelFor, { isKnownModel: isCodexModel }),
    );
    doc.check();
    expect(modelAttrs(doc)).toEqual(expected);
    expect(serializeEditorDoc(doc).value).toBe(value);
  });
});

describe("pasting into a path query", () => {
  const skillLabelFor = (name: string) => ({ label: name, description: null });

  function paste(prompt: string | ProseMirrorNode, pasted: string, pathQueryActive = true) {
    const promptDoc =
      typeof prompt === "string"
        ? ProseMirrorNode.fromJSON(schema, buildDocJson(prompt, skillLabelFor))
        : prompt;
    const line = promptDoc.lastChild!;
    const lineBefore = line.textBetween(0, line.content.size, undefined, "\uFFFC");
    const literalLength = pastedPathQueryLength(lineBefore, pasted, pathQueryActive);
    const blocks = buildTiptapContent(pasted, skillLabelFor, { literalLength });
    const [first, ...rest] = blocks.map((block) => ProseMirrorNode.fromJSON(schema, block));
    const head = promptDoc.lastChild!.content.append(first!.content);
    const doc = schema.node("doc", null, [first!.copy(head), ...rest]);
    doc.check();
    return doc;
  }

  function boldText(doc: ProseMirrorNode) {
    const bold: string[] = [];
    doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type.name === "bold")) {
        bold.push(node.text!);
      }
    });
    return bold;
  }

  it.each(["src/__tests__/a.ts"])(
    "keeps %s literal after @ so file search can match it",
    (path) => {
      const doc = paste("Open @", path);
      expect(boldText(doc)).toEqual([]);
      expect(serializeEditorDoc(doc).value).toBe(`Open @${path}`);
    },
  );

  it("sends pasted double underscores as pasted", () => {
    const pasted = "#if defined(__i386__) || defined(__x86_64__)";
    expect(serializeEditorDoc(paste("", pasted, false)).value).toBe(pasted);
  });
});

describe("caret stops at styled edges", () => {
  function stateAt(value: string, pmPos: number) {
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, (name) => ({ label: name, description: null })),
    );
    return EditorState.create({ doc, selection: TextSelection.create(doc, pmPos) });
  }

  function typed(state: EditorState, text: string) {
    return serializeEditorDoc(state.apply(state.tr.insertText(text)).doc).value;
  }

  it("lets the caret step out in front of bold that starts the line", () => {
    const inside = stateAt("**bold** tail", 1);
    expect(caretTakesMarksBefore(inside)).toBe(false);
    expect(typed(inside, "x")).toBe("**xbold** tail");

    const step = stepCaretAcrossStyledEdge(inside, -1);
    expect(step).not.toBeNull();
    const outside = inside.apply(step!);
    expect(caretTakesMarksBefore(outside)).toBe(true);
    expect(typed(outside, "x")).toBe("x**bold** tail");
    expect(stepCaretAcrossStyledEdge(outside, -1)).toBeNull();

    const back = outside.apply(stepCaretAcrossStyledEdge(outside, 1)!);
    expect(typed(back, "x")).toBe("**xbold** tail");
  });

  it("lets the caret step out after bold that ends the line", () => {
    const inside = stateAt("head **bold**", 10);
    expect(caretTakesMarksBefore(inside)).toBe(true);
    expect(typed(inside, "x")).toBe("head **boldx**");
    expect(stepCaretAcrossStyledEdge(inside, -1)).toBeNull();

    const outside = inside.apply(stepCaretAcrossStyledEdge(inside, 1)!);
    expect(caretTakesMarksBefore(outside)).toBe(false);
    expect(typed(outside, "x")).toBe("head **bold**x");
  });
});

describe("inline code entry", () => {
  function editorFor(block = "paragraph", mark?: string) {
    const editor = new Editor({
      element: null,
      extensions: [
        StarterKit.configure({
          bold: false,
          code: false,
          codeBlock: false,
          italic: false,
          strike: false,
          trailingNode: false,
        }),
        ComposerBoldExtension,
        ComposerItalicExtension,
        ComposerStrikeExtension,
        ComposerCodeExtension,
        ComposerCodeBlockExtension,
        stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
      ],
      content: { type: "doc", content: [{ type: block }] },
    });
    // Unmounted editors need the same plugins that Tiptap installs on mount.
    editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
    if (mark) editor.commands.setMark(mark);
    onTestFinished(() => editor.destroy());
    return editor;
  }

  function type(editor: Editor, text: string) {
    for (const ch of text) {
      const { from, to } = editor.state.selection;
      const insert = () => editor.state.tr.insertText(ch, from, to);
      const handled = editor.state.plugins.some((plugin) =>
        plugin.props.handleTextInput?.call(plugin, editor.view, from, to, ch, insert),
      );
      if (!handled) editor.view.dispatch(insert());
    }
  }

  it.each(["prefix "])(
    "formats a filled pair after %j, leaves following text plain, and keeps the normal input rule",
    (prefix) => {
      const editor = editorFor();
      if (prefix === "@README.md") {
        editor.commands.insertContent({
          type: "composer-mention",
          attrs: { path: "README.md", source: prefix },
        });
      } else {
        type(editor, prefix);
      }
      const offset = editor.state.selection.from - 1;
      type(editor, "``");
      editor.commands.setTextSelection(offset + 2);
      type(editor, "hello world");
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}\`hello world\``);
      expect(editor.state.doc.firstChild?.lastChild?.marks).toEqual([]);

      editor.commands.setTextSelection(offset + 14);
      expect(editor.state.doc.textContent).toBe(
        `${prefix === "@README.md" ? "" : prefix}hello world`,
      );
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`${prefix}\`hello world\``);
      type(editor, " next `typed`");
      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        `${prefix}\`hello world\` next \`typed\``,
      );
      const formatted = editor.state.doc.toJSON();
      let undos = 0;
      while (editor.commands.undo()) undos += 1;
      expect(undos).toBeGreaterThan(0);
      expect(serializeEditorDoc(editor.state.doc).value).toBe("");
      for (let i = 0; i < undos; i += 1) expect(editor.commands.redo()).toBe(true);
      expect(editor.state.doc.toJSON()).toEqual(formatted);
    },
  );

  it.each([
    [
      "formats a pair",
      "do ",
      [
        { type: "text", text: "do " },
        { type: "text", marks: [{ type: "code" }], text: "xyz" },
      ],
    ],
  ])("%s whose backticks came from a dead key", (_name, prefix, content) => {
    const editor = editorFor();
    type(editor, prefix);
    editor.view.dispatch(editor.state.tr.insertText("`").setMeta("composition", 1));
    editor.view.dispatch(editor.state.tr.insertText("`").setMeta("composition", 2));
    editor.commands.setTextSelection(prefix.length + 2);
    type(editor, "xyz");
    expect(editor.state.doc.textContent).toBe(`${prefix}\`xyz\``);

    editor.commands.setTextSelection(prefix.length + 6);
    expect(editor.state.doc.firstChild?.toJSON().content).toEqual(content);
  });

  function marked(editor: Editor, name: string) {
    const text: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isText && node.marks.some((mark) => mark.type.name === name)) {
        text.push(node.text ?? "");
      }
    });
    return text;
  }

  /** Types `text` into a backtick pair and steps the caret out so it formats. */
  function typeCode(editor: Editor, text: string) {
    const offset = editor.state.selection.from;
    type(editor, "``");
    editor.commands.setTextSelection(offset + 1);
    type(editor, text);
    editor.commands.setTextSelection(offset + text.length + 2);
    expect(marked(editor, "code")).toContain(text);
  }

  it.each([{ mark: "bold", open: "**" }])(
    "keeps a $mark delimiter inside an earlier code span literal",
    ({ mark, open }) => {
      const editor = editorFor();
      typeCode(editor, `${open}foo`);
      type(editor, ` bar \`${open}`);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`\`${open}foo\` bar \`${open}`);
      expect(marked(editor, mark)).toEqual([]);
      expect(marked(editor, "code")).toEqual([`${open}foo`]);
    },
  );

  it.each(["use __dirname and __filename", "open __init__.py now"])(
    "keeps typed double underscores literal in %j",
    (input) => {
      const editor = editorFor();
      type(editor, input);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(input);
      expect(marked(editor, "bold")).toEqual([]);
    },
  );

  it.each(["re: *.ts and *.tsx x", "2 * 3 * 4", "**kwargs and **opts", "x ~~ y ~~ z", "*a *b"])(
    "keeps typed delimiters beside spaces literal in %j",
    (input) => {
      const editor = editorFor();
      type(editor, input);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(input);
    },
  );

  it.each([
    ["a *b* c", "italic", "b"],
    ["**two words**", "bold", "two words"],
    ["~~gone~~", "strike", "gone"],
  ])("still formats typed %j", (input, mark, text) => {
    const editor = editorFor();
    type(editor, input);
    expect(marked(editor, mark)).toEqual([text]);
  });
});

describe("surroundSelectionWithMark", () => {
  it.each([
    ["`", "hello", "say `hello` now"],
    ["*", "hello", "say *hello* now"],
  ])("formats a selection with %s like typed markers (%j)", (marker, selected, expected) => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, schema.text(`say ${selected} now`)),
    ]);
    const to = 5 + selected.length;
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, 5, to) });
    const tr = surroundSelectionWithMark(state, 5, to, marker);
    expect(tr).not.toBeNull();
    const formatted = state.apply(tr!);
    const typed = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(expected, (name) => ({
        label: name,
        description: null,
      })),
    );
    expect(formatted.doc.eq(typed)).toBe(true);
    expect(serializeEditorDoc(formatted.doc).value).toBe(expected);
    expect(formatted.doc.textBetween(formatted.selection.from, formatted.selection.to)).toBe(
      selected,
    );
  });
});
