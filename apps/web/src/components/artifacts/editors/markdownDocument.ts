import { ComposerMarkdownSourceExtension } from "@t3tools/client-runtime/composer-editor/markdown-source";
import {
  buildDocJson,
  ComposerBlockExtensions,
  ComposerBoldExtension,
  ComposerCodeBlockExtension,
  ComposerCodeExtension,
  ComposerItalicExtension,
  ComposerListExtensions,
  ComposerStrikeExtension,
  ComposerTaskItemExtension,
  ComposerTaskListExtension,
  serializeEditorDoc,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { getSchema, type JSONContent } from "@tiptap/core";
import { Node, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";

/** The message box's Markdown formatting, without its mentions, skills and context chips. */
export const DOCUMENT_EXTENSIONS = [
  StarterKit.configure({
    blockquote: false,
    bold: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    link: false,
    listItem: false,
    listKeymap: false,
    orderedList: false,
    strike: false,
    trailingNode: false,
    underline: false,
  }),
  ComposerMarkdownSourceExtension,
  ComposerItalicExtension,
  ComposerBoldExtension,
  ComposerStrikeExtension,
  ComposerCodeExtension,
  ComposerCodeBlockExtension,
  ...ComposerBlockExtensions,
  ...ComposerListExtensions,
  ComposerTaskListExtension,
  ComposerTaskItemExtension,
];

/** In a document, `@sam` and `$HOME` are words, not chips. */
function withoutChips(node: JSONContent): JSONContent {
  if (node.type?.startsWith("composer-")) {
    const text = node.attrs?.source ?? `$${node.attrs?.skillName ?? ""}`;
    return { type: "text", text, ...(node.marks ? { marks: node.marks } : {}) };
  }
  return node.content ? { ...node, content: node.content.map(withoutChips) } : node;
}

export const documentJson = (markdown: string) =>
  withoutChips(buildDocJson(markdown, () => null) as JSONContent);

export const documentMarkdown = (doc: ProseMirrorNode) => serializeEditorDoc(doc).value;

let schema: ReturnType<typeof getSchema> | undefined;

/**
 * Whether the editor gives this Markdown back unchanged. Some valid forms it would respell, such
 * as a list item wrapped over two lines, so those blocks are edited as their source instead.
 */
export function editsExactly(markdown: string): boolean {
  schema ??= getSchema(DOCUMENT_EXTENSIONS);
  try {
    return documentMarkdown(Node.fromJSON(schema, documentJson(markdown))) === markdown;
  } catch {
    return false;
  }
}
