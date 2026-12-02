import { useGT } from "gt-react";
import { useState } from "react";

import { makeWorkspaceFileDropHandlers } from "~/components/chat/workspaceFileDrop";
import { NOTE_BODY_MAX } from "~/components/issue/noteCapture.logic";
import { cn } from "~/lib/utils";

// A raw textarea: the note body is an editor surface that grows with the page, and `Textarea`
// caps its height and draws a field around it.
export function NoteBodyField(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onPasteFiles: (files: ReadonlyArray<File>) => void;
  readonly onSubmit?: () => void;
  readonly flush?: boolean;
}) {
  const gt = useGT();
  const [dragActive, setDragActive] = useState(false);
  const label = gt("Note", { $context: "the body of a note" });
  const drop = makeWorkspaceFileDropHandlers({
    setDragActive,
    addFiles: (files) => props.onPasteFiles(files),
    addFolders: () => {},
  });
  return (
    <textarea
      aria-label={label}
      placeholder={gt("Write in Markdown…")}
      maxLength={NOTE_BODY_MAX}
      value={props.value}
      onChange={(event) => props.onChange(event.currentTarget.value)}
      onPaste={(event) => {
        const files = Array.from(event.clipboardData.files);
        if (files.length === 0) return;
        event.preventDefault();
        props.onPasteFiles(files);
      }}
      onKeyDown={(event) => {
        const { onSubmit } = props;
        if (onSubmit === undefined || event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
          event.preventDefault();
          if (!event.repeat) onSubmit();
        }
      }}
      onDragEnter={drop.onDragEnter}
      onDragOver={drop.onDragOver}
      onDragLeave={drop.onDragLeave}
      onDrop={drop.onDrop}
      className={cn(
        "field-sizing-content min-h-32 w-full resize-none rounded-md bg-transparent py-1.5 text-sm leading-relaxed text-foreground outline-none wrap-anywhere placeholder:text-placeholder",
        props.flush ? "px-0" : "px-3",
        dragActive && "ring-2 ring-ring ring-inset",
      )}
    />
  );
}
