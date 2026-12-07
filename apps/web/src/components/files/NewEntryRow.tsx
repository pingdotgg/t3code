import { FilePlus2Icon, FolderPlusIcon } from "lucide-react";
import { useGT } from "gt-react";

import { Input } from "~/components/ui/input";
import type { FileEntryKind } from "./useFileEntryActions";

export interface NewEntryDraft {
  readonly id: number;
  readonly kind: FileEntryKind;
  /** Workspace-relative parent; "" is the root. */
  readonly parentPath: string;
  readonly value: string;
  readonly error: string | null;
}

export function NewEntryRow(props: {
  readonly draft: NewEntryDraft;
  readonly projectName: string;
  readonly onValueChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const folder = props.draft.parentPath.length === 0 ? props.projectName : props.draft.parentPath;
  return (
    <div className="flex flex-col gap-1 border-b border-border/60 bg-muted/24 px-2 py-1.5">
      <div className="flex min-w-0 items-center gap-1.5">
        {props.draft.kind === "directory" ? (
          <FolderPlusIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <FilePlus2Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <span className="max-w-[45%] shrink-0 truncate text-2xs text-muted-foreground">
          {folder}/
        </span>
        <Input
          size="compact"
          autoFocus
          value={props.draft.value}
          aria-label={props.draft.kind === "directory" ? gt`New folder name` : gt`New file name`}
          aria-invalid={props.draft.error !== null}
          onValueChange={props.onValueChange}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              props.onSubmit();
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              props.onCancel();
            }
          }}
        />
      </div>
      {props.draft.error === null ? null : (
        <span role="alert" className="text-2xs text-destructive">
          {props.draft.error}
        </span>
      )}
    </div>
  );
}
