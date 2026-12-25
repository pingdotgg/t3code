import {
  insertMarkdownBlock,
  type MarkdownBlock,
  markdownBlocks,
  replaceMarkdownBlock,
} from "@t3tools/shared/markdownBlocks";
import { type Editor, EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { T, useGT } from "gt-react";
import {
  BoldIcon,
  HeadingIcon,
  ItalicIcon,
  ListIcon,
  ListOrderedIcon,
  PlusIcon,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useImperativeHandle, useRef, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { FileSurfaceAction } from "~/components/files/fileSurfaceChrome";
import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";

import type { TextEditorProps } from "./editorTypes";
import {
  DOCUMENT_EXTENSIONS,
  documentJson,
  documentMarkdown,
  editsExactly,
} from "./markdownDocument";

/** Where in a block's text it was pressed, so the cursor lands there. */
interface PressedAt {
  readonly x: number;
  readonly y: number;
}

const isHeading = (block: MarkdownBlock) => /^ {0,3}#{1,6}(\s|$)/.test(block.text);

/**
 * The rendered document, with the block you click turning into an editor in place. Only that
 * block's Markdown is rewritten, so tables, images and spacing elsewhere stay as they were.
 */
export default function MarkdownArtifactEditor(props: TextEditorProps) {
  const [source, setSource] = useState(props.text);
  const [editing, setEditing] = useState<number | null>(null);
  const [pressed, setPressed] = useState<PressedAt | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  // The open block's text, which joins the document when the block closes or is saved.
  const draftRef = useRef<string | null>(null);
  const blocks = markdownBlocks(source);

  const withDraft = () => {
    const block = editing === null ? undefined : blocks[editing];
    const draft = draftRef.current;
    return block === undefined || draft === null || draft === block.text
      ? source
      : replaceMarkdownBlock(source, block, draft);
  };
  useImperativeHandle(props.handleRef, () => ({ read: async () => withDraft() }));

  const edit = (index: number | null, at: PressedAt | null = null) => {
    const next = withDraft();
    draftRef.current = null;
    setSource(next);
    setPressed(at);
    // Splitting or emptying the open block moves the ones after it.
    const shift = markdownBlocks(next).length - blocks.length;
    setEditing(
      index === null || editing === null || index <= editing ? index : Math.max(0, index + shift),
    );
  };
  const addBlock = () => {
    const current = withDraft();
    draftRef.current = null;
    const next = insertMarkdownBlock(current, markdownBlocks(current).at(-1), "…");
    setSource(next);
    setPressed(null);
    setEditing(markdownBlocks(next).length - 1);
    props.onChange();
  };

  return (
    <>
      <FormattingToolbar editor={editor} />
      <ScrollArea className="min-h-0 flex-1">
        <div className="mx-auto flex max-w-4xl flex-col px-6 py-4">
          {blocks.map((block, index) => (
            <div
              key={index === editing ? `${block.start}:editing` : `${block.start}:${block.text}`}
              // The gaps the reading view has, less the padding a block has here.
              className={cn(index > 0 && (isHeading(block) ? "mt-3" : "mt-[0.15rem]"))}
            >
              {index === editing ? (
                <BlockEditor
                  text={block.text}
                  pressed={pressed}
                  onEditor={setEditor}
                  onChange={(text) => {
                    draftRef.current = text;
                    props.onChange();
                  }}
                  onClose={() => edit(null)}
                />
              ) : (
                <ShownBlock block={block} onEdit={(at) => edit(index, at)} />
              )}
            </div>
          ))}
          <Button
            size="sm"
            variant="ghost-muted"
            className="mt-3 -ml-2 self-start"
            onClick={addBlock}
          >
            <PlusIcon aria-hidden />
            <T context="button, adds a paragraph to the end of a document">Add text</T>
          </Button>
        </div>
      </ScrollArea>
    </>
  );
}

/** Acts on the open block. It has a row of its own, so opening a block moves no text. */
function FormattingToolbar({ editor }: { readonly editor: Editor | null }) {
  const gt = useGT();
  const active = useEditorState({
    editor,
    selector: ({ editor }) => ({
      bold: editor?.isActive("bold") ?? false,
      italic: editor?.isActive("italic") ?? false,
      heading: editor?.isActive("heading") ?? false,
      bulletList: editor?.isActive("bulletList") ?? false,
      orderedList: editor?.isActive("orderedList") ?? false,
    }),
  });
  const actions = [
    {
      name: "bold",
      label: gt`Bold`,
      icon: BoldIcon,
      run: () => editor?.chain().focus().toggleBold().run(),
    },
    {
      name: "italic",
      label: gt`Italic`,
      icon: ItalicIcon,
      run: () => editor?.chain().focus().toggleItalic().run(),
    },
    {
      name: "heading",
      label: gt({ context: "formats a line as a heading" })`Heading`,
      icon: HeadingIcon,
      run: () => editor?.chain().focus().toggleHeading({ level: 2 }).run(),
    },
    {
      name: "bulletList",
      label: gt`Bulleted list`,
      icon: ListIcon,
      run: () => editor?.chain().focus().toggleBulletList().run(),
    },
    {
      name: "orderedList",
      label: gt`Numbered list`,
      icon: ListOrderedIcon,
      run: () => editor?.chain().focus().toggleOrderedList().run(),
    },
  ] as const;
  return (
    <div
      role="toolbar"
      aria-label={gt`Formatting`}
      className="flex shrink-0 gap-0.5 border-b border-border/60 px-2 py-1"
    >
      {actions.map(({ name, label, icon: Icon, run }) => (
        <FileSurfaceAction
          key={name}
          label={label}
          pressed={active?.[name] ?? false}
          disabled={editor === null}
          onPress={run}
        >
          <Icon className="size-3.5" />
        </FileSurfaceAction>
      ))}
    </div>
  );
}

function ShownBlock(props: {
  readonly block: MarkdownBlock;
  readonly onEdit: (at: PressedAt | null) => void;
}) {
  const gt = useGT();
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={gt`Edit this part`}
      className="-mx-2 cursor-text rounded-md px-2 py-1 outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onClickCapture={(event) => {
        // A link in the text is text here; following it would leave the edit.
        event.preventDefault();
        event.stopPropagation();
        const box = event.currentTarget.getBoundingClientRect();
        props.onEdit({ x: event.clientX - box.left, y: event.clientY - box.top });
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.target !== event.currentTarget) return;
        event.preventDefault();
        props.onEdit(null);
      }}
    >
      <ChatMarkdown text={props.block.text} cwd={undefined} />
    </div>
  );
}

interface BlockEditorProps {
  readonly text: string;
  readonly pressed: PressedAt | null;
  readonly onEditor: (editor: Editor | null) => void;
  readonly onChange: (text: string) => void;
  readonly onClose: () => void;
}

function BlockEditor(props: BlockEditorProps) {
  // Decided once: typing can pass through forms the rich editor would respell.
  const [rich] = useState(() => editsExactly(props.text));
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    props.onClose();
  };
  return (
    <div
      data-markdown-block
      className="-mx-2 rounded-md px-2 py-1 ring-2 ring-ring/60"
      onKeyDown={onKeyDown}
    >
      {rich ? <RichBlockEditor {...props} /> : <SourceBlockEditor {...props} />}
    </div>
  );
}

function RichBlockEditor(props: BlockEditorProps) {
  const { onEditor } = props;
  const editor = useEditor({
    extensions: DOCUMENT_EXTENSIONS,
    content: documentJson(props.text),
    onCreate: ({ editor }) => {
      const box = editor.view.dom.closest("[data-markdown-block]")?.getBoundingClientRect();
      const at =
        props.pressed && box
          ? editor.view.posAtCoords({
              left: box.left + props.pressed.x,
              top: box.top + props.pressed.y,
            })
          : null;
      editor.commands.focus(at?.pos ?? "end", { scrollIntoView: false });
    },
    editorProps: {
      attributes: { class: "chat-markdown composer-tiptap text-sm leading-relaxed outline-none" },
    },
    onUpdate: ({ editor }) => props.onChange(documentMarkdown(editor.state.doc)),
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the editor, which exists only while this block is open, to the toolbar
  useEffect(() => {
    onEditor(editor);
    return () => onEditor(null);
  }, [editor, onEditor]);
  return <EditorContent editor={editor} />;
}

function SourceBlockEditor(props: BlockEditorProps) {
  const gt = useGT();
  return (
    <textarea
      autoFocus
      defaultValue={props.text}
      aria-label={gt`Edit this part as Markdown`}
      spellCheck
      className="field-sizing-content w-full resize-none bg-transparent py-1 font-mono text-xs leading-relaxed outline-none"
      onChange={(event) => props.onChange(event.target.value)}
    />
  );
}
