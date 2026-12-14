/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId, MoorageArtifact } from "@t3tools/contracts";
import { Node, type Editor, type JSONContent } from "@tiptap/core";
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
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { FileSurfaceAction } from "~/components/files/fileSurfaceChrome";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { addNotePicture, reasonOf } from "./change";
import { freshUrl } from "./files";
import { useNoteDraft, type NoteState } from "./noteDraft";

const word = (value: unknown) => (typeof value === "string" ? value : "");

/** A picture in a note. The note holds only its key; the server keeps the file beside it. */
const NotePicture = Node.create<{ urlOf: (key: string) => Promise<string | null> }>({
  name: "picture",
  group: "block",
  atom: true,
  draggable: true,
  addOptions() {
    return { urlOf: () => Promise.resolve(null) };
  },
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
    const { urlOf } = this.options;
    return ({ node }) => {
      const dom = document.createElement("img");
      const name = word(node.attrs.file);
      const key = word(node.attrs.key);
      dom.alt = word(node.attrs.alt) || name;
      dom.className = "my-3 max-h-80 max-w-full rounded-md border";
      const load = () => void urlOf(key).then((url) => url && (dom.src = url));
      if (key) load();
      // Its address ran out, or the server was away: one new address, not one after the other.
      dom.addEventListener("error", load, { once: true });
      return { dom };
    };
  },
});

const extensionsFor = (environmentId: EnvironmentId, number: number) => [
  StarterKit.configure({ heading: { levels: [1, 2, 3] }, link: { openOnClick: false } }),
  TaskList,
  TaskItem.configure({ nested: true }),
  NotePicture.configure({
    urlOf: (pictureKey) =>
      freshUrl(environmentId, { _tag: "moorage-artifact", number, pictureKey }),
  }),
];

const picturesIn = (files: FileList | undefined) =>
  [...(files ?? [])].filter((file) => file.type.startsWith("image/"));

type KeepPicture = (file: File) => Promise<string>;

async function addPictures(
  editor: Editor,
  files: ReadonlyArray<File>,
  keep: KeepPicture,
  at?: number,
) {
  for (const file of files) {
    const toastId = toastManager.add({
      type: "loading",
      title: `Uploading ${file.name}`,
      timeout: 0,
    });
    try {
      const key = await keep(file);
      if (editor.isDestroyed) continue;
      const picture = { type: "picture", attrs: { file: file.name, key, alt: file.name } };
      const place = editor.chain().focus();
      if (at === undefined) place.insertContent(picture).run();
      else place.insertContentAt(Math.min(at, editor.state.doc.content.size), picture).run();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: `${file.name} was not added`,
        description: reasonOf(error),
      });
    } finally {
      toastManager.close(toastId);
    }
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

function Tools({ editor, keep }: { readonly editor: Editor; readonly keep: KeepPicture }) {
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
          void addPictures(editor, picturesIn(event.target.files ?? undefined), keep);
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

function SaveLine({
  state: { status, problem },
  onRetry,
  onMine,
  onOther,
}: {
  readonly state: NoteState;
  readonly onRetry: () => void;
  readonly onMine: () => void;
  readonly onOther: () => void;
}) {
  if (status === "changed")
    return (
      <div
        role="alert"
        className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2.5 text-sm"
      >
        <div className="min-w-0 flex-[1_1_16rem]">
          <p className="font-medium">This note was changed somewhere else</p>
          <p className="text-muted-foreground">Your text is still here, but not saved.</p>
        </div>
        <Button size="sm" variant="outline" onClick={onOther}>
          Use the other text
        </Button>
        <Button size="sm" onClick={onMine}>
          Keep mine
        </Button>
      </div>
    );
  return (
    <div
      role="status"
      className="mt-2 flex min-h-6 flex-wrap items-center gap-x-2 text-xs text-muted-foreground"
    >
      {status === "not-saved" ? (
        <>
          <span className="font-medium text-destructive">Not saved</span>
          <span>{problem}</span>
          <Button size="xs" variant="ghost-muted" onClick={onRetry}>
            Try again
          </Button>
        </>
      ) : status === "saving" ? (
        "Saving…"
      ) : (
        "Saved"
      )}
    </div>
  );
}

/** A note, written in the editor packages T3 Code's composer uses. It saves itself. */
export function NoteEditor({
  environmentId,
  artifact,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  readonly readOnly: boolean;
}) {
  const { number } = artifact;
  const { draft, state } = useNoteDraft(environmentId, artifact);
  const keep = (file: File) => addNotePicture(environmentId, number, file);
  const [extensions] = useState(() => extensionsFor(environmentId, number));
  const editor = useEditor({
    extensions,
    content: state.note as JSONContent,
    editable: !readOnly,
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
        void addPictures(editor, pictures, keep, view.state.selection.from);
        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        const pictures = moved ? [] : picturesIn(event.dataTransfer?.files);
        if (pictures.length === 0) return false;
        event.stopPropagation();
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
        void addPictures(editor, pictures, keep, at);
        return true;
      },
    },
    onUpdate: ({ editor: now }) => draft.write({ note: now.getJSON() }),
  });
  const { replaced } = state;
  const showOther = useEffectEvent(() => {
    const { from, to } = editor.state.selection;
    const focused = editor.isFocused;
    editor.commands.setContent(state.note as JSONContent, { emitUpdate: false });
    const end = editor.state.doc.content.size;
    if (focused)
      editor.commands.setTextSelection({ from: Math.min(from, end), to: Math.min(to, end) });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the editor keeps its own text, so one that replaces it has to be put in
  useEffect(() => {
    if (replaced > 0) showOther();
  }, [replaced]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the editor keeps its own switch for whether it can be written in
  useEffect(() => editor.setEditable(!readOnly, false), [editor, readOnly]);
  const isEmpty = useEditorState({ editor, selector: ({ editor: now }) => now.isEmpty });
  return (
    <>
      <div className="overflow-hidden rounded-lg border focus-within:border-ring">
        {readOnly ? null : <Tools editor={editor} keep={keep} />}
        <div className="relative">
          {isEmpty ? (
            <p className="pointer-events-none absolute top-3 left-4 text-sm leading-relaxed text-placeholder">
              {readOnly ? "Nothing is written here" : "Write here"}
            </p>
          ) : null}
          <EditorContent editor={editor} />
        </div>
      </div>
      {readOnly ? null : (
        <SaveLine
          state={state}
          onRetry={draft.retry}
          onMine={draft.keepMine}
          onOther={draft.takeOther}
        />
      )}
    </>
  );
}
