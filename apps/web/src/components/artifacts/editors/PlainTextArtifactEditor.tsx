import { useImperativeHandle, useRef } from "react";

import type { TextEditorProps } from "./editorTypes";

/** Data, diagrams and code, edited as the text they are. */
export default function PlainTextArtifactEditor(props: TextEditorProps) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(props.handleRef, () => ({
    read: async () => inputRef.current?.value ?? props.text,
  }));
  return (
    <textarea
      ref={inputRef}
      defaultValue={props.text}
      aria-label={props.fileName}
      spellCheck={false}
      autoFocus
      className="min-h-0 flex-1 resize-none bg-transparent px-4 py-3 font-mono text-xs leading-relaxed outline-none"
      onChange={props.onChange}
    />
  );
}
