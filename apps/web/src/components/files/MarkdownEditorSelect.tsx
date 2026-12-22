import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { FileTextIcon, PenLineIcon } from "lucide-react";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useLocalStorage } from "~/hooks/useLocalStorage";

const MarkdownEditor = Schema.Literals(["t3-viewer", "sanu-writer"]);
export type MarkdownEditor = typeof MarkdownEditor.Type;
export const DEFAULT_MARKDOWN_EDITOR = import.meta.env.SANU_DOCUMENT_EDITOR
  ? "sanu-writer"
  : "t3-viewer";

export function useMarkdownEditorPreference() {
  return useLocalStorage("sanucode.markdownEditor", DEFAULT_MARKDOWN_EDITOR, MarkdownEditor);
}

const names = { "t3-viewer": "T3 Viewer", "sanu-writer": "Sanu Writer" };

export function MarkdownEditorSelect({
  value,
  onChange,
  compact = false,
}: {
  value: MarkdownEditor;
  onChange: (editor: MarkdownEditor) => void;
  compact?: boolean;
}) {
  const gt = useGT();
  const Icon = value === "sanu-writer" ? PenLineIcon : FileTextIcon;
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger
        aria-label={gt`Markdown editor`}
        size={compact ? "compact" : "sm"}
        variant={compact ? "ghost" : "default"}
        className={compact ? "shrink-0" : "w-full sm:w-44"}
      >
        {compact ? <Icon /> : null}
        <SelectValue className={compact ? "hidden @[30rem]/file-bar:block" : undefined}>
          {names[value]}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false} matchTriggerWidth={!compact}>
        <SelectItem value="t3-viewer">{names["t3-viewer"]}</SelectItem>
        <SelectItem value="sanu-writer">{names["sanu-writer"]}</SelectItem>
      </SelectPopup>
    </Select>
  );
}
