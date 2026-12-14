/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { Node, type Editor } from "@tiptap/core";
import { TaskItem } from "@tiptap/extension-task-item";
import { TaskList } from "@tiptap/extension-task-list";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
  BoldIcon,
  Heading1Icon,
  Heading2Icon,
  ImagePlusIcon,
  ItalicIcon,
  ListChecksIcon,
  ListIcon,
  ListOrderedIcon,
  Redo2Icon,
  Undo2Icon,
  type LucideIcon,
} from "lucide-react";
import { useRef } from "react";

import { FileSurfaceAction } from "~/components/files/fileSurfaceChrome";
import { loadUrl } from "./files";
import type { NoteNode } from "./sample";
import { tryKeepFile } from "./store";

const word = (value: unknown) => (typeof value === "string" ? value : "");

/** A picture in a note. The note holds only which file it is; the file is kept beside it. */
const NotePicture = Node.create({
  name: "picture",
  group: "block",
  atom: true,
  draggable: true,
  addAttributes() {
    return {
      file: { default: "" },
      key: { default: null },
      alt: { default: "" },
    };
  },
  parseHTML() {
    return [{ tag: "img[data-note-picture]" }];
  },
  renderHTML({ node }) {
    return ["img", { "data-note-picture": "", alt: word(node.attrs.alt) }];
  },
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement("img");
      const name = word(node.attrs.file);
      const key = word(node.attrs.key);
      dom.alt = word(node.attrs.alt) || name;
      dom.className = "my-3 max-h-80 max-w-full rounded-md border";
      void loadUrl({ name, mimeType: "", bytes: 0, ...(key ? { key } : {}) }).then((url) => {
        if (url) dom.src = url;
      });
      return { dom };
    };
  },
});

const EXTENSIONS = [
  StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: false } }),
  TaskList,
  TaskItem.configure({ nested: true }),
  NotePicture,
];

const picturesIn = (files: FileList | undefined) =>
  [...(files ?? [])].filter((file) => file.type.startsWith("image/"));

async function addPictures(editor: Editor, files: ReadonlyArray<File>, at?: number) {
  for (const file of files) {
    const kept = await tryKeepFile(file);
    if (kept === null || editor.isDestroyed) continue;
    const picture = { type: "picture", attrs: { file: kept.name, key: kept.key, alt: kept.name } };
    const place = editor.chain().focus();
    if (at === undefined) place.insertContent(picture).run();
    else place.insertContentAt(at, picture).run();
  }
}

interface Tool {
  readonly label: string;
  readonly icon: LucideIcon;
  readonly isOn?: (editor: Editor) => boolean;
  readonly isOff?: (editor: Editor) => boolean;
  readonly run: (editor: Editor) => void;
}

const TOOLS: ReadonlyArray<Tool> = [
  {
    label: "Heading",
    icon: Heading1Icon,
    isOn: (editor) => editor.isActive("heading", { level: 1 }),
    run: (editor) => editor.chain().focus().toggleHeading({ level: 1 }).run(),
  },
  {
    label: "Small heading",
    icon: Heading2Icon,
    isOn: (editor) => editor.isActive("heading", { level: 2 }),
    run: (editor) => editor.chain().focus().toggleHeading({ level: 2 }).run(),
  },
  {
    label: "Bold",
    icon: BoldIcon,
    isOn: (editor) => editor.isActive("bold"),
    run: (editor) => editor.chain().focus().toggleBold().run(),
  },
  {
    label: "Italic",
    icon: ItalicIcon,
    isOn: (editor) => editor.isActive("italic"),
    run: (editor) => editor.chain().focus().toggleItalic().run(),
  },
  {
    label: "List",
    icon: ListIcon,
    isOn: (editor) => editor.isActive("bulletList"),
    run: (editor) => editor.chain().focus().toggleBulletList().run(),
  },
  {
    label: "Numbered list",
    icon: ListOrderedIcon,
    isOn: (editor) => editor.isActive("orderedList"),
    run: (editor) => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    label: "Checklist",
    icon: ListChecksIcon,
    isOn: (editor) => editor.isActive("taskList"),
    run: (editor) => editor.chain().focus().toggleTaskList().run(),
  },
];

const HISTORY: ReadonlyArray<Tool> = [
  {
    label: "Undo",
    icon: Undo2Icon,
    isOff: (editor) => !editor.can().undo(),
    run: (editor) => editor.chain().focus().undo().run(),
  },
  {
    label: "Redo",
    icon: Redo2Icon,
    isOff: (editor) => !editor.can().redo(),
    run: (editor) => editor.chain().focus().redo().run(),
  },
];

function Tools({ editor }: { readonly editor: Editor }) {
  const picker = useRef<HTMLInputElement>(null);
  const state = useEditorState({
    editor,
    selector: ({ editor: now }) => ({
      on: TOOLS.map((tool) => tool.isOn?.(now) ?? false),
      off: HISTORY.map((tool) => tool.isOff?.(now) ?? false),
    }),
  });
  return (
    <div
      role="toolbar"
      aria-label="Write"
      // The text keeps the focus, so what is typed right after a press lands in the note.
      onMouseDown={(event) => event.preventDefault()}
      className="flex flex-wrap items-center gap-0.5 border-b bg-muted px-1 py-0.5"
    >
      {TOOLS.map((tool, index) => (
        <FileSurfaceAction
          key={tool.label}
          label={tool.label}
          pressed={state.on[index] ?? false}
          onPress={() => tool.run(editor)}
        >
          <tool.icon className="size-4" />
        </FileSurfaceAction>
      ))}
      <FileSurfaceAction label="Add a picture" onPress={() => picker.current?.click()}>
        <ImagePlusIcon className="size-4" />
      </FileSurfaceAction>
      <input
        ref={picker}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(event) => {
          void addPictures(editor, picturesIn(event.target.files ?? undefined));
          event.target.value = "";
        }}
      />
      <span className="flex-1" />
      {HISTORY.map((tool, index) => (
        <FileSurfaceAction
          key={tool.label}
          label={tool.label}
          disabled={state.off[index] ?? false}
          focusableWhenDisabled
          onPress={() => tool.run(editor)}
        >
          <tool.icon className="size-4" />
        </FileSurfaceAction>
      ))}
    </div>
  );
}

/** A note, written in the editor packages T3 Code's composer uses. Every change is kept at once. */
export function NoteEditor({
  initial,
  onChange,
}: {
  readonly initial: NoteNode;
  readonly onChange: (note: NoteNode) => void;
}) {
  const editor = useEditor({
    extensions: EXTENSIONS,
    content: initial,
    editorProps: {
      attributes: {
        "aria-label": "Text of the note",
        role: "textbox",
        "aria-multiline": "true",
        class: "composer-tiptap min-h-64 px-4 py-3 text-sm leading-relaxed outline-none",
      },
      handlePaste: (view, event) => {
        const pictures = picturesIn(event.clipboardData?.files);
        if (pictures.length === 0) return false;
        void addPictures(editor, pictures, view.state.selection.from);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        const pictures = moved ? [] : picturesIn(event.dataTransfer?.files);
        if (pictures.length === 0) return false;
        event.stopPropagation();
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        void addPictures(editor, pictures, at);
        return true;
      },
    },
    onUpdate: ({ editor: now }) => onChange(now.getJSON()),
  });
  const isEmpty = useEditorState({ editor, selector: ({ editor: now }) => now.isEmpty });
  return (
    <>
      <div className="overflow-hidden rounded-lg border focus-within:border-ring">
        <Tools editor={editor} />
        <div className="relative">
          {isEmpty ? (
            <p className="pointer-events-none absolute top-3 left-4 text-sm leading-relaxed text-placeholder">
              Write here
            </p>
          ) : null}
          <EditorContent editor={editor} />
        </div>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">Kept in this browser while you write.</p>
    </>
  );
}
