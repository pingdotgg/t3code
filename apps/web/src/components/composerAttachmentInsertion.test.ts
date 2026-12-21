import { Editor, Node, type Extensions, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { expect, it, vi } from "vite-plus/test";

import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import {
  formatInlineContextReference,
  inlineContextReferenceReplacement,
  insertInlineContextReference,
  leadingBoundary,
  trailingBoundary,
} from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { captureComposerAttachmentInsertion } from "@t3tools/client-runtime/composer-editor/attachment-insertion";
import { ComposerMarkdownSourceExtension } from "@t3tools/client-runtime/composer-editor/markdown-source";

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

it.each<{
  name: string;
  content: JSONContent[];
  select: (editor: Editor) => boolean;
  chip: boolean;
  prompt: string;
  afterType?: string;
}>([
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
  {
    name: "the caret at the start of bold text",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "bold", marks: [{ type: "bold" }] }],
      },
    ],
    select: (editor: Editor) => editor.commands.setTextSelection(1),
    chip: true,
    prompt: `${formatInlineContextReference(image)} **bold**`,
    afterType: `${formatInlineContextReference(image)} x**bold**`,
  },
  {
    name: "the caret at the start of bold text after a space",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "hi " },
          { type: "text", text: "bold", marks: [{ type: "bold" }] },
        ],
      },
    ],
    select: (editor: Editor) => editor.commands.setTextSelection(4),
    chip: true,
    prompt: `hi ${formatInlineContextReference(image)} **bold**`,
    afterType: `hi ${formatInlineContextReference(image)} x**bold**`,
  },
])("replaces $name with the pasted image", ({ content, select, chip, prompt, afterType }) => {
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
    expect(editor.state.selection.empty).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("x"));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(afterType ?? `${prompt}x`);
  } finally {
    editor.destroy();
  }
});

const secondImage = { kind: "image", contextId: "image_second", label: "second.png" } as const;
const imageRef = formatInlineContextReference(image);
const secondImageRef = formatInlineContextReference(secondImage);

it.each<{
  name: string;
  pos: number;
  items: ReadonlyArray<typeof image | typeof secondImage>;
  typeAfter?: string;
  expected: string;
  styled: string[];
}>([
  {
    name: "an image inside",
    pos: 6,
    items: [image],
    typeAfter: "x",
    expected: `hi **${imageRef} xbold**`,
    styled: ["composer-context-reference", " xbold"],
  },
  {
    name: "images at the end of",
    pos: 10,
    items: [image, secondImage],
    expected: `hi **bold ${imageRef} ${secondImageRef}**`,
    styled: ["bold ", "composer-context-reference", " ", "composer-context-reference"],
  },
])(
  "keeps bold text bold after pasting $name its shown Markdown source",
  ({ pos, items, typeAfter, expected, styled }) => {
    const editor = createEditor(
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "hi " },
              { type: "text", text: "bold", marks: [{ type: "bold" }] },
            ],
          },
        ],
      },
      [ComposerMarkdownSourceExtension],
    );
    try {
      using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
      // Selecting inside `bold` reveals `**bold**` as source; place caret at `pos`.
      editor.commands.setTextSelection(4);
      editor.commands.setTextSelection(pos);
      expect(captureComposerAttachmentInsertion(editor, () => "draft").insert(items)).toBe(true);
      if (typeAfter) editor.view.dispatch(editor.state.tr.insertText(typeAfter));
      editor.commands.setTextSelection(1);
      expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
      const boldNodes: string[] = [];
      editor.state.doc.descendants((node) => {
        if (node.isInline && node.marks.some((mark) => mark.type.name === "bold"))
          boldNodes.push(node.isText ? node.text! : node.type.name);
      });
      expect(boldNodes).toEqual(styled);
    } finally {
      editor.destroy();
    }
  },
);

it("omits the leading space only after paired opening Markdown delimiters", () => {
  const ref = formatInlineContextReference(image);
  expect(insertInlineContextReference("**bold**", 2, image).prompt).toBe(`**${ref} bold**`);
  expect(insertInlineContextReference("hi **bold**", 5, image).prompt).toBe(`hi **${ref} bold**`);
  expect(insertInlineContextReference("`code`", 1, image).prompt).toBe(`\`${ref} code\``);
  expect(insertInlineContextReference("hi\n**bold**", 5, image).prompt).toBe(`hi\n**${ref} bold**`);
  for (const [prompt, start] of [
    ["(**bold**)", 3],
    ["—**bold**—", 3],
    ["(`code`)", 2],
    ["😀**bold**", 4],
    ["重要**bold**", 4],
  ] as const) {
    expect(leadingBoundary(prompt, start), JSON.stringify([prompt, start])).toBe("");
  }

  for (const [prompt, start] of [
    ["a**", 3],
    ["2*3", 2],
    ["**bold**", 8],
    ["hi**bold**", 4],
    ["\uFFFC**bold**", 3],
    ["```md\n**bold**\n```", 8],
    ["**` x ` bar**", 7],
  ] as const) {
    expect(leadingBoundary(prompt, start), JSON.stringify([prompt, start])).toBe(" ");
  }
});

it("omits the trailing space only before paired closing emphasis or strike delimiters", () => {
  const ref = formatInlineContextReference(image);
  expect(insertInlineContextReference("hi\n**bold**", 9, image).prompt).toBe(`hi\n**bold ${ref}**`);
  expect(
    inlineContextReferenceReplacement("hi **[bold]**", { start: 5, end: 11 }, [image]),
  ).toEqual({
    start: 5,
    end: 11,
    text: ref,
  });
  for (const [prompt, end] of [
    ["(**bold**)", 7],
    ["**bold** next", 6],
    ["**bold**😀", 6],
    ["**bold**`code`", 6],
  ] as const) {
    expect(trailingBoundary(prompt, end), JSON.stringify([prompt, end])).toBe("");
  }

  for (const [prompt, end] of [
    ["hi bold", 4],
    ["a**", 1],
    ["**bold**x", 6],
    ["**bold**\uFFFC", 6],
    ["```md\n**bold**\n```", 12],
    ["`**bold**\nrest`", 7],
  ] as const) {
    expect(trailingBoundary(prompt, end), JSON.stringify([prompt, end])).toBe(" ");
  }
});
