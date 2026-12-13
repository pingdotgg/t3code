import { DRIVE_MEMORY_FOLDER, type DriveFile, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { BrainIcon, PlusIcon, SearchIcon, SlidersHorizontalIcon } from "lucide-react";
import { RegistryContext } from "@effect/atom-react";
import { useContext, useState, type CSSProperties } from "react";

import { usePrimaryEnvironmentId } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { cn } from "../../../lib/utils";
import { CapyTextButton } from "../CapyListKit";
import { DriveRadioMenu } from "../drive/DriveMenu";
import {
  CapyGroup,
  CapyIconButton,
  CapyPageHeader,
  CapyPageShell,
  CapySegmented,
} from "../CapyPage";
import { DriveAge, DRIVE_TABLE_HEAD_CLASS } from "../drive/DriveTable";
import { type DriveScopeRow, useDriveScopes } from "../drive/driveScopes";
import { driveListFiles, driveSummary } from "../drive/driveState";
import { MemoryEditor, type MemorySelection } from "./MemoryEditor";
import { parseMemoryNote } from "./memoryNotes";

type MemoryView = "all" | "everywhere" | "projects";
type MemorySort = "updated" | "title";

// One spelling of the list input, so a save can refresh the exact query each group reads.
const memoryListInput = (scope: string) => ({
  scope,
  prefix: DRIVE_MEMORY_FOLDER,
  includeText: true,
});

export const MEMORY_COLUMNS: CSSProperties = {
  gridTemplateColumns: "minmax(0,1.2fr) minmax(0,1.6fr) minmax(5.5rem,auto)",
};

/** Capy's Memory: durable notes agents keep across threads, everywhere or per project. */
export function MemoryPage() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const { rows, summary } = useDriveScopes(environmentId);
  const [view, setView] = useState<MemoryView>("all");
  const [sort, setSort] = useState<MemorySort>("updated");
  const [searchOpen, setSearchOpen] = useState(false);
  const [text, setText] = useState("");
  const [selection, setSelection] = useState<MemorySelection | null>(null);
  const registry = useContext(RegistryContext);

  const memoryScopes = rows.filter(
    (row) =>
      (row.kind === "personal" && view !== "projects") ||
      (row.kind === "project" && view !== "everywhere"),
  );
  const writableScopes = rows.filter((row) => row.kind === "personal" || row.kind === "project");

  return (
    <CapyPageShell>
      <CapyPageHeader
        title={gt`Memory`}
        actions={
          <>
            <CapyIconButton
              label={gt`Search memories`}
              icon={SearchIcon}
              active={searchOpen}
              onClick={() => setSearchOpen((value) => !value)}
            />
            <DriveRadioMenu<MemorySort>
              label={gt`Display options`}
              icon={SlidersHorizontalIcon}
              heading={gt`Ordering`}
              value={sort}
              options={[
                { value: "updated", label: gt`Updated at` },
                { value: "title", label: gt`Alphabetical` },
              ]}
              onChange={setSort}
            />
            <CapyIconButton
              label={gt`New memory`}
              icon={PlusIcon}
              onClick={() => setSelection({ kind: "new" })}
            />
          </>
        }
      />
      <div className="flex min-h-0 flex-1">
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-col overflow-y-auto px-4 pt-2 pb-6",
            selection ? "w-1/2 shrink-0 border-r border-border" : "flex-1",
          )}
        >
          <div className="flex flex-col gap-2 pb-2">
            <CapySegmented<MemoryView>
              value={view}
              onChange={setView}
              options={[
                { value: "all", label: gt({ context: "memory filter" })`All` },
                { value: "everywhere", label: gt`Everywhere` },
                { value: "projects", label: gt`Projects` },
              ]}
            />
            {searchOpen ? (
              <input
                autoFocus
                value={text}
                onChange={(event) => setText(event.currentTarget.value)}
                placeholder={gt`Search memories`}
                className="h-8 rounded-md border border-border bg-card px-3 text-ui outline-none focus:ring-1 focus:ring-ring focus:ring-inset"
              />
            ) : null}
            {summary ? (
              <p className="text-xs text-muted-foreground">
                {gt`Each memory is a markdown file agents can read and add to, in the memory folder of a drive under ${{ path: summary.rootPath }}.`}
              </p>
            ) : null}
          </div>
          <div className={DRIVE_TABLE_HEAD_CLASS} style={MEMORY_COLUMNS}>
            <span>{gt`Title`}</span>
            <span>{gt`When this applies`}</span>
            <span>{gt({ context: "memory table column" })`Updated`}</span>
          </div>
          {environmentId === null ? null : (
            <div className="peer flex flex-col gap-1.5">
              {memoryScopes.map((row) => (
                <MemoryScopeGroup
                  key={row.scope}
                  environmentId={environmentId}
                  row={row}
                  needle={text.trim().toLowerCase()}
                  sort={sort}
                  selection={selection}
                  onSelect={setSelection}
                />
              ))}
            </div>
          )}
          {environmentId === null ? null : (
            <div className="hidden flex-col items-center gap-3 py-10 text-center peer-empty:flex">
              <BrainIcon aria-hidden className="size-5 text-muted-foreground" />
              <span className="text-ui font-medium text-foreground">{gt`No memories yet`}</span>
              <span className="max-w-sm text-xs text-muted-foreground">
                {gt`Tell T3 Code something you'd like it to remember, like standing rules or preferences, or ask a thread to save one here.`}
              </span>
              <CapyTextButton onClick={() => setSelection({ kind: "new" })}>
                <PlusIcon aria-hidden className="size-3.5" />
                {gt`New memory`}
              </CapyTextButton>
            </div>
          )}
        </div>
        {selection && environmentId !== null ? (
          <MemoryEditor
            key={selection.kind === "new" ? "new" : `${selection.scope}:${selection.path}`}
            environmentId={environmentId}
            selection={selection}
            scopes={writableScopes}
            onClose={() => setSelection(null)}
            onSaved={(next) => {
              registry.refresh(driveSummary({ environmentId, input: {} }));
              for (const row of writableScopes) {
                registry.refresh(
                  driveListFiles({ environmentId, input: memoryListInput(row.scope) }),
                );
              }
              setSelection(next);
            }}
          />
        ) : null}
      </div>
    </CapyPageShell>
  );
}

function MemoryScopeGroup({
  environmentId,
  row,
  needle,
  sort,
  selection,
  onSelect,
}: {
  environmentId: EnvironmentId;
  row: DriveScopeRow;
  needle: string;
  sort: MemorySort;
  selection: MemorySelection | null;
  onSelect: (selection: MemorySelection) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    row.fileCount === 0
      ? null
      : driveListFiles({
          environmentId,
          input: memoryListInput(row.scope),
        }),
  );
  const notes = (query.data?.files ?? [])
    .filter((file: DriveFile) => file.path.endsWith(".md"))
    .map((file) => ({
      file,
      note: parseMemoryNote(
        file.text ?? "",
        file.path.slice(DRIVE_MEMORY_FOLDER.length + 1, -3).replaceAll("-", " "),
      ),
    }))
    .filter(({ note }) =>
      needle === ""
        ? true
        : `${note.title}\n${note.description}\n${note.body}`.toLowerCase().includes(needle),
    )
    .toSorted((a, b) =>
      sort === "title"
        ? a.note.title.localeCompare(b.note.title)
        : b.file.updatedAt.localeCompare(a.file.updatedAt),
    );
  if (notes.length === 0) return null;
  return (
    <CapyGroup title={row.kind === "personal" ? gt`Everywhere` : row.label} count={notes.length}>
      {notes.map(({ file, note }) => {
        const selected =
          selection?.kind === "existing" &&
          selection.scope === row.scope &&
          selection.path === file.path;
        return (
          <button
            key={file.path}
            type="button"
            onClick={() => onSelect({ kind: "existing", scope: row.scope, path: file.path })}
            className={cn(
              "grid h-11 w-full min-w-0 items-center gap-4 rounded-md px-2 pl-7 text-left text-ui outline-hidden hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
              selected && "bg-accent",
            )}
            style={MEMORY_COLUMNS}
          >
            <span className="truncate font-medium text-foreground">{note.title}</span>
            <span className="truncate text-xs text-muted-foreground">
              {note.description || note.body.split("\n").find((line) => line.trim() !== "")}
            </span>
            <span className="text-xs text-muted-foreground">
              <DriveAge timestamp={file.updatedAt} />
            </span>
          </button>
        );
      })}
    </CapyGroup>
  );
}
