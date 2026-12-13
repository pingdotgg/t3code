import { DRIVE_MEMORY_FOLDER, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../../confirmDialog";
import { cn } from "../../../lib/utils";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { CapyTextButton } from "../CapyListKit";
import { CapyEmpty, CapyIconButton } from "../CapyPage";
import { type DriveScopeRow, PERSONAL_DRIVE_SCOPE } from "../drive/driveScopes";
import {
  driveDeleteFile,
  driveListFiles,
  driveReadFile,
  driveWriteFile,
} from "../drive/driveState";
import {
  type MemoryNote,
  memoryNotePath,
  parseMemoryNote,
  serializeMemoryNote,
} from "./memoryNotes";

export type MemorySelection =
  | { readonly kind: "new" }
  | { readonly kind: "existing"; readonly scope: string; readonly path: string };

const FIELD_CLASS =
  "w-full rounded-md border border-border bg-card px-2.5 text-ui text-foreground outline-none focus:ring-1 focus:ring-ring focus:ring-inset";

/** The side panel that reads, edits, moves and forgets one memory. */
export function MemoryEditor({
  environmentId,
  selection,
  scopes,
  onClose,
  onSaved,
}: {
  environmentId: EnvironmentId;
  selection: MemorySelection;
  scopes: ReadonlyArray<DriveScopeRow>;
  onClose: () => void;
  onSaved: (next: MemorySelection | null) => void;
}) {
  const gt = useGT();
  const existing = useEnvironmentQuery(
    selection.kind === "existing"
      ? driveReadFile({ environmentId, input: { scope: selection.scope, path: selection.path } })
      : null,
  );
  if (selection.kind === "existing" && existing.data === null) {
    return (
      <section className="flex min-w-0 flex-1 flex-col">
        <CapyEmpty>{existing.error ?? gt`Loading memory`}</CapyEmpty>
      </section>
    );
  }
  return (
    <MemoryForm
      environmentId={environmentId}
      selection={selection}
      scopes={scopes}
      initial={
        selection.kind === "existing" && existing.data
          ? parseMemoryNote(existing.data.contents, selection.path)
          : { title: "", description: "", body: "" }
      }
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}

function MemoryForm({
  environmentId,
  selection,
  scopes,
  initial,
  onClose,
  onSaved,
}: {
  environmentId: EnvironmentId;
  selection: MemorySelection;
  scopes: ReadonlyArray<DriveScopeRow>;
  initial: MemoryNote;
  onClose: () => void;
  onSaved: (next: MemorySelection | null) => void;
}) {
  const gt = useGT();
  const writeFile = useAtomCommand(driveWriteFile);
  const deleteFile = useAtomCommand(driveDeleteFile);
  const [note, setNote] = useState(initial);
  const [where, setWhere] = useState(
    selection.kind === "existing" ? selection.scope : PERSONAL_DRIVE_SCOPE,
  );
  const [saving, setSaving] = useState(false);
  const taken = useEnvironmentQuery(
    driveListFiles({ environmentId, input: { scope: where, prefix: DRIVE_MEMORY_FOLDER } }),
  );
  const whereLabel = (scope: string) => {
    const row = scopes.find((candidate) => candidate.scope === scope);
    return row === undefined || row.kind === "personal" ? gt`Everywhere` : row.label;
  };
  const canSave = note.title.trim() !== "" && note.body.trim() !== "" && !saving;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    const contents = serializeMemoryNote(note);
    const moving = selection.kind === "existing" && selection.scope !== where;
    const path =
      selection.kind === "existing" && !moving
        ? selection.path
        : memoryNotePath(note.title, new Set((taken.data?.files ?? []).map((file) => file.path)));
    const result = await writeFile({
      environmentId,
      input: { scope: where, path, contents },
    });
    if (result._tag === "Success" && moving) {
      await deleteFile({ environmentId, input: { scope: selection.scope, path: selection.path } });
    }
    setSaving(false);
    if (result._tag === "Success") {
      onSaved({ kind: "existing", scope: where, path: result.value.path });
    }
  };

  const forget = async () => {
    if (selection.kind !== "existing") return;
    const confirmed = await requestConfirmDialog(
      gt`Forget this memory?
Agents will stop finding it. Threads that already read it may still remember it.`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    const result = await deleteFile({
      environmentId,
      input: { scope: selection.scope, path: selection.path },
    });
    if (result._tag === "Success") onSaved(null);
  };

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border pr-2 pl-4">
        <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">
          {selection.kind === "new" ? gt`New memory` : gt`Edit memory`}
        </span>
        {selection.kind === "existing" ? (
          <CapyIconButton
            label={gt`Forget memory`}
            icon={Trash2Icon}
            onClick={() => void forget()}
          />
        ) : null}
        <CapyIconButton label={gt`Close memory panel`} icon={XIcon} onClick={onClose} />
      </div>
      <form
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          {gt`Title`}
          <input
            autoFocus={selection.kind === "new"}
            value={note.title}
            onChange={(event) => setNote({ ...note, title: event.currentTarget.value })}
            placeholder={gt`Standing rules`}
            className={cn(FIELD_CLASS, "h-8")}
          />
        </label>
        <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          {gt`When this applies`}
          <input
            value={note.description}
            onChange={(event) => setNote({ ...note, description: event.currentTarget.value })}
            placeholder={gt`Any time you open a pull request`}
            className={cn(FIELD_CLASS, "h-8")}
          />
        </label>
        <div className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          {gt`Where`}
          <Select
            value={where}
            onValueChange={(value) => {
              if (typeof value === "string") setWhere(value);
            }}
          >
            <SelectTrigger size="sm" className="w-full min-w-0" aria-label={gt`Where`}>
              <SelectValue>{whereLabel(where)}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {scopes.map((row) => (
                <SelectItem key={row.scope} value={row.scope}>
                  {row.kind === "personal" ? gt`Everywhere` : row.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        <label className="flex min-h-48 flex-1 flex-col gap-1.5 text-xs font-medium text-muted-foreground">
          {gt`Memory`}
          <textarea
            value={note.body}
            onChange={(event) => setNote({ ...note, body: event.currentTarget.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void save();
              }
            }}
            placeholder={gt`Merge each pull request yourself once it is green and reviewed.`}
            className={cn(
              FIELD_CLASS,
              "min-h-40 flex-1 resize-none py-2 font-normal leading-relaxed",
            )}
          />
        </label>
        <div className="flex items-center justify-end gap-1.5">
          <CapyTextButton outlined={false} onClick={onClose}>
            {gt`Cancel`}
          </CapyTextButton>
          <CapyTextButton disabled={!canSave} onClick={() => void save()}>
            {gt`Save`}
          </CapyTextButton>
        </div>
      </form>
    </section>
  );
}
