import "./snippetTitle.css";
import { useState } from "react";
import { useGT } from "gt-react";
export function SnippetTitleField({
  title,
  onCommit,
  pending = false,
  doubleClick = false,
  editing = false,
  onEditing,
}: {
  title: string;
  onCommit: (title: string) => void;
  pending?: boolean;
  doubleClick?: boolean;
  editing?: boolean;
  onEditing?: (value: boolean) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<string | null>(null);
  const edit = () => {
    setDraft(title);
    onEditing?.(true);
  };
  const finish = (save: boolean) => {
    if (save && draft?.trim()) onCommit(draft.trim());
    setDraft(null);
    onEditing?.(false);
  };
  const style =
    "block min-w-0 max-w-full truncate rounded-sm text-left text-2xs font-medium text-muted-foreground";
  return draft === null && !editing ? (
    <button
      type="button"
      aria-label={gt`Rename snippet`}
      data-snippet-title-naming={pending || undefined}
      className={`${style} cursor-text`}
      onDoubleClick={edit}
      onClick={
        doubleClick
          ? (e) => {
              if (e.detail === 0) edit();
            }
          : edit
      }
    >
      {title}
    </button>
  ) : (
    <input
      aria-label={gt`Snippet title`}
      className={`${style} w-full bg-background px-1 outline-none ring-1 ring-ring`}
      maxLength={60}
      autoFocus
      onFocus={(e) => e.currentTarget.select()}
      value={draft ?? title}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter" || e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(e.key === "Enter");
        }
      }}
    />
  );
}
