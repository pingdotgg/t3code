/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  CameraIcon,
  LayoutGridIcon,
  PackageIcon,
  ListIcon,
  MessageSquareIcon,
  NotebookPenIcon,
  SearchIcon,
  UploadIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";

import { PageEmptyState } from "~/components/PageEmptyState";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useSidebarVisibility } from "~/components/ui/sidebar";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";
import { requestConfirmDialog } from "~/confirmDialog";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { cn } from "~/lib/utils";
import { setOpenMode } from "../panel/openMode";
import { PagePanel, type ItemPlace } from "../panel/PagePanel";
import { useCutTooltip } from "../sidebar/cutTooltip";
import { PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";
import { ArtifactHead, ArtifactRow } from "./ArtifactRow";
import { ArtifactView } from "./ArtifactView";
import {
  filterArtifacts,
  labelOf,
  lookOf,
  SHOW_GROUPS,
  showLook,
  type Artifact,
  type Show,
} from "./sample";
import { addFiles, addNote, startOver, useChangedExamples } from "./store";
import { ArtifactPicture } from "./thread/ArtifactPicture";
import type { ThreadArtifact } from "./thread/threadArtifacts";

const FileArtifactView = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./thread/FileArtifactView").then((module) => ({ default: module.FileArtifactView })),
  ),
);
const SnapDialog = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./SnapDialog").then((module) => ({ default: module.SnapDialog })),
  ),
);

interface ListChoices {
  /** Every artifact of the Project or Product. */
  readonly all: ReadonlyArray<Artifact>;
  readonly show: Show;
  readonly query: string;
  readonly onShow: (show: Show) => void;
  readonly onQuery: (query: string) => void;
}

function ShowIcon({ show }: { readonly show: Show }) {
  const Icon = showLook(show).icon;
  return <Icon aria-hidden className="size-4 shrink-0" />;
}

export function ArtifactsSidebar({ all, show, query, onShow, onQuery }: ListChoices) {
  return (
    <>
      <PageSidebarSection>
        <Input
          aria-label="Find an artifact by number, name or thread"
          placeholder="Find by name or thread"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
      </PageSidebarSection>
      {SHOW_GROUPS.map(({ title, kinds }) => (
        <PageSidebarChoices<Show>
          key={title}
          title={title}
          value={show}
          options={kinds.map((kind) => ({
            value: kind,
            label: showLook(kind).many,
            icon: <ShowIcon show={kind} />,
            count: filterArtifacts(all, kind).length,
          }))}
          onChange={onShow}
        />
      ))}
    </>
  );
}

function ShowChoice({ show, all }: { readonly show: Show; readonly all: ReadonlyArray<Artifact> }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ShowIcon show={show} />
      <span className="min-w-0 flex-1 truncate">{showLook(show).many}</span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {filterArtifacts(all, show).length}
      </span>
    </span>
  );
}

/** The left side's choices as one control, where the left side is closed. */
function ShowSelect({ all, show, onShow }: Pick<ListChoices, "all" | "show" | "onShow">) {
  return (
    <Select value={show} onValueChange={(next) => (next === null ? undefined : onShow(next))}>
      <SelectTrigger size="sm" aria-label="Show">
        <SelectValue>
          <ShowChoice show={show} all={all} />
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {SHOW_GROUPS.map(({ title, kinds }) => (
          <SelectGroup key={title}>
            <SelectGroupLabel>{title}</SelectGroupLabel>
            {kinds.map((kind) => (
              <SelectItem key={kind} value={kind} hideIndicator>
                <ShowChoice show={kind} all={all} />
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** A button that keeps only its icon where the line has no room for its words. */
function BarButton({
  icon: Icon,
  label,
  onClick,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly onClick: () => void;
}) {
  const tooltip = useCutTooltip(label, "bottom");
  return (
    <Button size="sm" variant="outline" onClick={onClick} {...tooltip}>
      <Icon />
      <span data-cut-name className="@max-xl/bar:sr-only">
        {label}
      </span>
    </Button>
  );
}

function Card({
  artifact,
  selected,
  onOpen,
}: {
  readonly artifact: Artifact;
  readonly selected: boolean;
  readonly onOpen: (artifact: Artifact) => void;
}) {
  const { icon: Icon, label } = lookOf(artifact);
  return (
    <button
      type="button"
      data-artifact={artifact.number}
      aria-current={selected ? "true" : undefined}
      onClick={() => onOpen(artifact)}
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border bg-card text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected && "bg-accent hover:bg-accent",
      )}
    >
      <ArtifactPicture artifact={artifact} className="aspect-[16/10] w-full border-b" />
      <span className="block px-3 py-2.5">
        <span className="flex items-center gap-2 text-sm">
          <Icon aria-label={label} className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
        </span>
        <span className="mt-1 flex h-5 items-center gap-2 text-xs text-muted-foreground">
          {artifact.number > 0 ? <span className="tabular-nums">{artifact.number}</span> : null}
          <span className="min-w-0 flex-1 truncate">{artifact.thread ?? artifact.by}</span>
          {artifact.running ? (
            <Badge variant="success">Running</Badge>
          ) : (
            <span>{artifact.age}</span>
          )}
        </span>
      </span>
    </button>
  );
}

const LAYOUT = "moorage:artifacts-layout";

const hasFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");

export function ArtifactsMain({
  shown,
  project,
  selected,
  onOpen,
  onOpenNew,
  thread,
  onAllThreads,
  ...choices
}: ListChoices & {
  /** The name of the one thread the list shows. */
  readonly thread: string | undefined;
  readonly onAllThreads: () => void;
  readonly shown: ReadonlyArray<Artifact>;
  /** Where something new is put. */
  readonly project: string;
  readonly selected: number | undefined;
  readonly onOpen: (artifact: Pick<Artifact, "number">) => void;
  /** Opens something just made, also when the list hides its kind. */
  readonly onOpenNew: (number: number) => void;
}) {
  const { all, show, query, onQuery } = choices;
  const sidebarShown = useSidebarVisibility();
  const [layout, setLayout] = useState(() => localStorage.getItem(LAYOUT) ?? "list");
  const [snapping, setSnapping] = useState(false);
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const changed = useChangedExamples();

  const upload = async (files: ReadonlyArray<File>) => {
    const numbers = await addFiles(files, project);
    const last = numbers.at(-1);
    if (last !== undefined) onOpenNew(last);
  };
  const reset = async () => {
    const question =
      "Start over with the examples?\nEverything you added or changed on this page goes away.";
    const sure = await (requestConfirmDialog(question, { variant: "destructive" }) ??
      window.confirm(question));
    if (sure) startOver();
  };
  const chooseFiles = () => picker.current?.click();
  const newNote = () => onOpenNew(addNote(project));

  return (
    <div
      className="@container/bar relative flex min-h-0 flex-1 flex-col"
      onDragOver={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(event) => {
        const to = event.relatedTarget;
        if (!(to instanceof Node && event.currentTarget.contains(to))) setDropping(false);
      }}
      onDrop={(event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        setDropping(false);
        void upload([...event.dataTransfer.files]);
      }}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        {sidebarShown ? null : (
          <div className="min-w-36 max-w-48 flex-1">
            <ShowSelect {...choices} />
          </div>
        )}
        {!sidebarShown && query.trim() ? (
          <Button
            size="sm"
            variant="ghost-muted"
            className="max-w-48 min-w-0"
            aria-label={`Clear the search for ${query.trim()}`}
            onClick={() => onQuery("")}
          >
            <SearchIcon />
            <span className="min-w-0 truncate">{query.trim()}</span>
            <XIcon />
          </Button>
        ) : null}
        {thread === undefined ? null : (
          <Button
            size="sm"
            variant="secondary"
            className="max-w-64 min-w-0"
            aria-label={`Only from ${thread}. Show all threads`}
            onClick={onAllThreads}
          >
            <MessageSquareIcon />
            <span className="min-w-0 truncate">{thread}</span>
            <XIcon />
          </Button>
        )}
        <ToggleGroup
          aria-label="Layout"
          value={[layout]}
          onValueChange={([next]) => {
            if (!next) return;
            setLayout(next);
            localStorage.setItem(LAYOUT, next);
          }}
        >
          <ToggleGroupItem value="list" aria-label="List">
            <ListIcon />
          </ToggleGroupItem>
          <ToggleGroupItem value="grid" aria-label="Pictures">
            <LayoutGridIcon />
          </ToggleGroupItem>
        </ToggleGroup>
        <div className="ml-auto flex gap-2">
          <BarButton icon={UploadIcon} label="Upload" onClick={chooseFiles} />
          <BarButton icon={CameraIcon} label="New Snap" onClick={() => setSnapping(true)} />
          <BarButton icon={NotebookPenIcon} label="New note" onClick={newNote} />
        </div>
        <input
          ref={picker}
          type="file"
          aria-label="Files to add"
          multiple
          hidden
          onChange={(event) => {
            void upload([...(event.target.files ?? [])]);
            event.target.value = "";
          }}
        />
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {shown.length === 0 ? null : layout === "list" ? (
          <div>
            <ArtifactHead />
            {shown.map((entry) => (
              <ArtifactRow
                key={entry.number}
                artifact={entry}
                selected={entry.number === selected}
                onOpen={onOpen}
              />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-4 p-4">
            {shown.map((entry) => (
              <Card
                key={entry.number}
                artifact={entry}
                selected={entry.number === selected}
                onOpen={onOpen}
              />
            ))}
          </div>
        )}
        {shown.length > 0 ? null : all.length === 0 ? (
          <div className="px-6 py-16">
            <PageEmptyState
              icon={<PackageIcon />}
              title="Nothing here yet"
              description="Pages, pictures, films and files that agents make in this Project come here by themselves. You can add your own too."
            >
              <Button size="sm" variant="outline" onClick={chooseFiles}>
                <UploadIcon />
                Upload
              </Button>
            </PageEmptyState>
          </div>
        ) : (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            {query.trim()
              ? "Nothing matches this search."
              : `No ${showLook(show).many.toLowerCase()} yet.`}
          </p>
        )}
        <div className="flex min-h-7 flex-wrap items-center gap-x-2 px-4 py-3 text-xs text-muted-foreground">
          {all.some((entry) => "stored" in entry)
            ? null
            : "Example data. What you add or change stays in this browser."}
          {changed && thread === undefined ? (
            <Button size="xs" variant="ghost-muted" onClick={() => void reset()}>
              Start over
            </Button>
          ) : null}
        </div>
      </ScrollArea>
      {dropping ? (
        <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-ring bg-background/90 text-sm font-medium">
          Drop the files to add them
        </div>
      ) : null}
      {snapping ? (
        <Suspense>
          <SnapDialog
            project={project}
            onClose={() => setSnapping(false)}
            onSaved={(number) => {
              setSnapping(false);
              onOpenNew(number);
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

/** The artifact the page's address names, in the place a Work Item would have. */
export function PageArtifactPanel({
  number,
  all,
  list,
  place,
  threadRef,
  onMove,
  onClose,
}: {
  readonly number: number;
  readonly all: ReadonlyArray<Artifact | ThreadArtifact>;
  readonly list: ReadonlyArray<Artifact | ThreadArtifact>;
  /** The one thread the page shows, whose own files the server holds. */
  readonly threadRef: ScopedThreadRef | null;
  readonly place: ItemPlace;
  readonly onMove: (artifact: Artifact) => void;
  readonly onClose: () => void;
}) {
  const artifact = all.find((entry) => entry.number === number);
  return (
    <PagePanel
      place={place}
      name={artifact ? (number > 0 ? `${labelOf(artifact)} ${number}` : artifact.title) : null}
      areaLabel="Open artifact"
      row={`[data-artifact="${number}"]`}
      onClose={onClose}
    >
      {artifact && "stored" in artifact && artifact.stored && threadRef ? (
        <Suspense>
          <FileArtifactView
            key={artifact.key}
            artifact={artifact}
            file={artifact.stored}
            list={list.filter((entry) => "key" in entry)}
            threadRef={threadRef}
            onMove={onMove}
            onClose={onClose}
          />
        </Suspense>
      ) : artifact ? (
        <ArtifactView
          artifact={artifact}
          list={list}
          mode={place.narrow ? null : place.mode}
          covers={place.narrow}
          onMode={setOpenMode}
          onMove={onMove}
          onClose={onClose}
        />
      ) : (
        <div className="flex items-start justify-between p-1">
          <p className="p-4 text-sm text-muted-foreground">This artifact is gone.</p>
          <Button size="icon-sm" variant="ghost" aria-label="Close artifact" onClick={onClose}>
            <XIcon />
          </Button>
        </div>
      )}
    </PagePanel>
  );
}
