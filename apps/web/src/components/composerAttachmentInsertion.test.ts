import { Editor, Node, type Extensions, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { expect, it, vi } from "vite-plus/test";

import { serializeEditorDoc } from "../composer-rich-text-doc";
import { formatInlineContextReference } from "../lib/composerContextReferences";
import { captureComposerAttachmentInsertion } from "./composerAttachmentInsertion";

const image = { kind: "image", contextId: "image_pending", label: "picture.png" } as const;

function createEditor(content: JSONContent, extensions: Extensions = []) {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      Node.create({
        name: "composer-context-reference",
        group: "inline",
        inline: true,
        atom: true,
        addAttributes: () => ({
          kind: { default: "" },
          contextId: { default: "" },
          label: { default: "" },
          source: { default: "" },
        }),
      }),
      ...extensions,
    ],
    content,
  });
  editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
  return editor;
}

it.each([{ name: "continued typing", selected: "", insertedBefore: "" }])(
  "keeps the paste point and current caret after $name",
  ({ selected, insertedBefore }) => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: `Before ${selected}` }] }],
    });
    try {
      // Headless Tiptap has no mounted view, so its lifecycle getter reports destroyed.
      using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, 8, 8 + selected.length),
        ),
      );
      const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
      if (insertedBefore) editor.view.dispatch(editor.state.tr.insertText(insertedBefore, 1));
      editor.view.dispatch(editor.state.tr.insertText("yaz"));
      expect(insertion.insert([image])).toBe(true);
      expect(serializeEditorDoc(editor.state.doc).value).toContain(
        formatInlineContextReference(image),
      );
      insertion.dispose();
      editor.view.dispatch(editor.state.tr.insertText("maya"));

      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        `${insertedBefore}Before ${formatInlineContextReference(image)} yazmaya`,
      );
    } finally {
      editor.destroy();
    }
  },
);

it("does not delete a later text selection when fallback insertion runs after capture loss", () => {
  const editor = createEditor({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "original text" }] }],
  });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 5)));
    const insertion = captureComposerAttachmentInsertion(editor, () => "draft-1");
    editor.commands.setContent(
      {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "new text" }] }],
      },
      { emitUpdate: false },
    );
    // Select "new" after the original paragraph was replaced.
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 4)),
    );
    expect(insertion.insert([image])).toBe(false);

    const file = new File(["img"], "picture.png", { type: "image/png" });
    expect(
      captureComposerAttachmentInsertion(editor, () => "draft-1", "caret").insert([image], {
        kind: "add",
        targetKey: "draft-1",
        images: [
          {
            id: "pending",
            name: "picture.png",
            mimeType: "image/png",
            sizeBytes: file.size,
            file,
            index: 0,
          },
        ],
      }),
    ).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      `${formatInlineContextReference(image)} new text`,
    );
    expect(editor.commands.undo()).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe("new text");
  } finally {
    editor.destroy();
  }
});

it.each([
  {
    name: "a Select All",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Draft" }] }],
    select: (editor: Editor) => editor.commands.selectAll(),
    chip: true,
    prompt: `${formatInlineContextReference(image)} `,
  },
  {
    name: "text in a code block",
    content: [{ type: "codeBlock", content: [{ type: "text", text: "code" }] }],
    select: (editor: Editor) => editor.commands.setTextSelection({ from: 1, to: 5 }),
    chip: false,
    prompt: `\`\`\`\n${formatInlineContextReference(image)} `,
  },
  {
    name: "the caret after a plain-text closing fence",
    content: ["```ts", "x", "```"].map((text) => ({
      type: "paragraph",
      content: [{ type: "text", text }],
    })),
    select: (editor: Editor) => editor.commands.setTextSelection(14),
    chip: true,
    prompt: `\`\`\`ts\nx\n\`\`\`\n${formatInlineContextReference(image)} `,
  },
])("replaces $name with the pasted image", ({ content, select, chip, prompt }) => {
  const editor = createEditor({ type: "doc", content });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    select(editor);
    expect(captureComposerAttachmentInsertion(editor, () => "draft").insert([image])).toBe(true);
    let chips = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "composer-context-reference") chips++;
    });
    expect(chips).toBe(chip ? 1 : 0);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(prompt);
  } finally {
    editor.destroy();
  }
});
