/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  CameraIcon,
  LayoutGridIcon,
  ListIcon,
  MessageSquareIcon,
  NotebookPenIcon,
  PackageIcon,
  SearchIcon,
  Trash2Icon,
  UnplugIcon,
  UploadIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { lazy, Suspense, useRef, useState, type ReactNode } from "react";

import { PageEmptyState } from "~/components/PageEmptyState";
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
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useAllEnvironmentShellsBootstrapped, useProjects } from "~/state/entities";
import { useThreadShells } from "../shared/threadShells";
import { useDebouncedValue } from "~/state/queries";
import { setOpenMode } from "../panel/openMode";
import { PagePanel, useItemPlace, type ItemPlace } from "../panel/PagePanel";
import type { ProjectSearch } from "../products/projectSearch";
import { defaultCheckout, scopeOf } from "../products/scope";
import { useScope } from "../products/store";
import { useOpenItem } from "../products/useOpenItem";
import { useCutTooltip } from "../sidebar/cutTooltip";
import { PageSidebar, PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";
import { ArtifactAge } from "./ArtifactAge";
import { ArtifactPicture } from "./ArtifactPicture";
import { ArtifactHead, ArtifactRow } from "./ArtifactRow";
import { addFiles, addNote, bringBack, emptyBin, type MadeFor } from "./change";
import {
  total,
  useArtifactCounts,
  useArtifactList,
  useMayChangeArtifacts,
  type ArtifactFilter,
} from "./data";
import { labelOf, lookOf, madeIn, SHOW_GROUPS, showLook, type Artifact, type Show } from "./kinds";
import { OpenArtifact } from "./OpenArtifact";
import { ReadMore } from "./ReadMore";
import { usePageServers } from "./server";
import { SnapState } from "./SnapState";
import { useMakerName } from "./useMakerName";

const SnapDialog = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./SnapDialog").then((module) => ({ default: module.SnapDialog })),
  ),
);

/** A server takes this many places to narrow a list by. */
const PLACES = 500;

interface ListChoices {
  readonly show: Show;
  /** How many a choice would show; undefined until it is known. */
  readonly countOf: (show: Show) => number | undefined;
  readonly query: string;
  readonly onShow: (show: Show) => void;
  readonly onQuery: (query: string) => void;
}

function ShowIcon({ show }: { readonly show: Show }) {
  const Icon = showLook(show).icon;
  return <Icon aria-hidden className="size-4 shrink-0" />;
}

function ArtifactsSidebar({ show, countOf, query, onShow, onQuery }: ListChoices) {
  return (
    <>
      <PageSidebarSection>
        <Input
          aria-label="Find an artifact by number, name or thread"
          placeholder="Find by name or thread"
          value={query}
          maxLength={200}
          onChange={(event) => onQuery(event.target.value)}
        />
      </PageSidebarSection>
      {SHOW_GROUPS.map(({ title, kinds }) => (
        <PageSidebarChoices<Show>
          key={title}
          title={title}
          value={show}
          options={kinds.map((kind) => {
            const count = countOf(kind);
            return {
              value: kind,
              label: showLook(kind).many,
              icon: <ShowIcon show={kind} />,
              ...(count === undefined ? {} : { count }),
            };
          })}
          onChange={onShow}
        />
      ))}
    </>
  );
}

function ShowChoice({ show, countOf }: Pick<ListChoices, "show" | "countOf">) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ShowIcon show={show} />
      <span className="min-w-0 flex-1 truncate">{showLook(show).many}</span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{countOf(show)}</span>
    </span>
  );
}

/** The left side's choices as one control, where the left side is closed. */
function ShowSelect({ show, countOf, onShow }: Pick<ListChoices, "show" | "countOf" | "onShow">) {
  return (
    <Select value={show} onValueChange={(next) => (next === null ? undefined : onShow(next))}>
      <SelectTrigger size="sm" aria-label="Show">
        <SelectValue>
          <ShowChoice show={show} countOf={countOf} />
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {SHOW_GROUPS.map(({ title, kinds }) => (
          <SelectGroup key={title}>
            <SelectGroupLabel>{title}</SelectGroupLabel>
            {kinds.map((kind) => (
              <SelectItem key={kind} value={kind} hideIndicator>
                <ShowChoice show={kind} countOf={countOf} />
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** Which server the page shows, where more than one keeps artifacts. */
export function ArtifactServerSelect({
  asked,
  onChoose,
}: {
  readonly asked: string | undefined;
  readonly onChoose: (env: string | undefined) => void;
}) {
  const { page, choices, usual } = usePageServers(asked);
  const server = "server" in page ? page.server : undefined;
  if (server === undefined || choices.filter(({ id }) => id !== server.id).length === 0)
    return null;
  return (
    <Select
      value={server.id}
      onValueChange={(next) => {
        if (next !== null) onChoose(next === usual ? undefined : next);
      }}
    >
      <SelectTrigger size="sm" className="w-auto max-w-48" aria-label="Server">
        <SelectValue>{server.label}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {choices.map(({ id, label }) => (
          <SelectItem key={id} value={id}>
            {label}
          </SelectItem>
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
  disabled = false,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
}) {
  const tooltip = useCutTooltip(label, "bottom");
  return (
    <Button size="sm" variant="outline" disabled={disabled} onClick={onClick} {...tooltip}>
      <Icon />
      <span data-cut-name className="@max-xl/bar:sr-only">
        {label}
      </span>
    </Button>
  );
}

interface EntryProps {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly selected: boolean;
  readonly onOpen: (artifact: Artifact) => void;
  readonly onBringBack?: ((artifact: Artifact) => void) | undefined;
}

function Card({ environmentId, artifact, selected, onOpen, onBringBack }: EntryProps) {
  const { icon: Icon, label } = lookOf(artifact);
  const by = useMakerName(environmentId, artifact);
  return (
    <div className="relative min-w-0 [contain-intrinsic-block-size:auto_13rem] [content-visibility:auto]">
      <button
        type="button"
        data-artifact={artifact.number}
        aria-current={selected ? "true" : undefined}
        onClick={() => onOpen(artifact)}
        className={cn(
          "block w-full min-w-0 overflow-hidden rounded-lg border bg-card text-left outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected && "bg-accent hover:bg-accent",
        )}
      >
        <ArtifactPicture
          environmentId={environmentId}
          artifact={artifact}
          className="aspect-[16/10] w-full border-b"
        />
        <span className="block px-3 py-2.5">
          <span className="flex items-center gap-2 text-sm">
            <Icon aria-label={label} className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
            <SnapState artifact={artifact} />
          </span>
          <span className="mt-1 flex h-5 items-center gap-2 text-xs text-muted-foreground">
            <span className="tabular-nums">{artifact.number}</span>
            <span className="min-w-0 flex-1 truncate">
              {artifact.thread ? madeIn(artifact) : by}
            </span>
            <span>
              <ArtifactAge at={artifact.removedAt ?? artifact.madeAt} />
            </span>
          </span>
        </span>
      </button>
      {onBringBack ? (
        <Button
          size="xs"
          variant="outline"
          className="absolute top-2 right-2"
          onClick={() => onBringBack(artifact)}
        >
          Bring back
        </Button>
      ) : null}
    </div>
  );
}

const LAYOUT = "moorage:artifacts-layout";

const hasFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");

const Waiting = () => (
  <p role="status" className="p-6 text-sm text-muted-foreground">
    Loading artifacts…
  </p>
);

/** The whole page has nothing to list, and why. */
function Instead({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <PageEmptyState icon={<UnplugIcon />} title={title} description={description}>
        {children}
      </PageEmptyState>
    </div>
  );
}

/** A line over the list: what is on screen may be old. */
function Stale({
  children,
  onRetry,
}: {
  readonly children: string;
  readonly onRetry?: () => void;
}) {
  return (
    <div
      role="status"
      className="m-3 flex items-center justify-between gap-3 rounded-lg border border-warning/30 bg-warning-surface px-3 py-2 text-xs"
    >
      <span>{children}</span>
      {onRetry ? (
        <Button size="xs" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

function ArtifactsMain({
  environmentId,
  serverName,
  connected,
  list,
  listTotal,
  madeFor,
  selected,
  onOpen,
  onOpenNew,
  thread,
  onAllThreads,
  ...choices
}: ListChoices & {
  readonly environmentId: EnvironmentId;
  readonly serverName: string;
  readonly connected: boolean;
  readonly list: ReturnType<typeof useArtifactList>;
  readonly listTotal: number;
  /** The name of the one thread the list shows. */
  readonly thread: string | undefined;
  readonly onAllThreads: () => void;
  /** Where something new is put. */
  readonly madeFor: MadeFor;
  readonly selected: number | undefined;
  readonly onOpen: (artifact: Artifact) => void;
  /** Opens something just made, also when the list hides its kind. */
  readonly onOpenNew: (number: number) => void;
}) {
  const { show, query, countOf, onQuery } = choices;
  const bin = show === "bin";
  const mayChange = useMayChangeArtifacts(environmentId);
  const sidebarShown = useSidebarVisibility();
  const [layout, setLayout] = useState(() => localStorage.getItem(LAYOUT) ?? "list");
  const [snapping, setSnapping] = useState(false);
  const [dropping, setDropping] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const shown = list.artifacts;
  const everything = countOf("all");

  const upload = async (files: ReadonlyArray<File>) => {
    const last = files.length === 0 ? null : await addFiles(environmentId, files, madeFor);
    if (last) onOpenNew(last.number);
  };
  const newNote = async () => {
    const made = await addNote(environmentId, madeFor);
    if (made) onOpenNew(made.number);
  };
  const empty = async () => {
    const count = countOf("bin") ?? 0;
    const question = `Empty the bin?\n${count === 1 ? "One artifact goes" : `${count} artifacts go`} away for good. This can't be undone.`;
    const sure = await (requestConfirmDialog(question, { variant: "destructive" }) ??
      window.confirm(question));
    if (sure) await emptyBin(environmentId);
  };
  const chooseFiles = () => picker.current?.click();
  const entry = (artifact: Artifact): EntryProps => ({
    environmentId,
    artifact,
    selected: artifact.number === selected,
    onOpen,
    onBringBack: bin && mayChange ? (chosen) => void bringBack(environmentId, chosen) : undefined,
  });

  return (
    <div
      className="@container/bar relative flex min-h-0 flex-1 flex-col"
      onDragOver={(event) => {
        if (!mayChange || !hasFiles(event)) return;
        event.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(event) => {
        const to = event.relatedTarget;
        if (!(to instanceof Node && event.currentTarget.contains(to))) setDropping(false);
      }}
      onDrop={(event) => {
        if (!mayChange || !hasFiles(event)) return;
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
        {!mayChange ? null : bin ? (
          <div className="ml-auto flex gap-2">
            <BarButton
              icon={Trash2Icon}
              label="Empty the bin"
              disabled={!connected || !countOf("bin")}
              onClick={() => void empty()}
            />
          </div>
        ) : (
          <div className="ml-auto flex gap-2">
            <BarButton
              icon={UploadIcon}
              label="Upload"
              disabled={!connected}
              onClick={chooseFiles}
            />
            <BarButton
              icon={CameraIcon}
              label="New Snap"
              disabled={!connected}
              onClick={() => setSnapping(true)}
            />
            <BarButton
              icon={NotebookPenIcon}
              label="New note"
              disabled={!connected}
              onClick={() => void newNote()}
            />
          </div>
        )}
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
      {list.counts !== null && !connected ? (
        <Stale>{`${serverName} is not connected. This is what was here last.`}</Stale>
      ) : null}
      {list.counts === null && !connected ? (
        <Instead
          title={`${serverName} is not connected`}
          description="Its artifacts show again when it reconnects."
        />
      ) : list.counts === null && list.error !== null ? (
        <Instead title="The artifacts could not be read" description={list.error}>
          <Button size="sm" variant="outline" onClick={list.retry}>
            Retry
          </Button>
        </Instead>
      ) : (
        <ScrollArea className="min-h-0 flex-1">
          {shown.length === 0 ? (
            list.loading || everything === undefined ? (
              <Waiting />
            ) : everything === 0 && !bin && !query.trim() ? (
              <div className="px-6 py-16">
                <PageEmptyState
                  icon={<PackageIcon />}
                  title="Nothing here yet"
                  description="Pages, pictures, films and files that agents make in this Project come here by themselves. You can add your own too."
                >
                  {mayChange ? (
                    <Button size="sm" variant="outline" onClick={chooseFiles}>
                      <UploadIcon />
                      Upload
                    </Button>
                  ) : null}
                </PageEmptyState>
              </div>
            ) : (
              <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                {query.trim()
                  ? "Nothing matches this search."
                  : bin
                    ? "The bin is empty."
                    : `No ${showLook(show).many.toLowerCase()} yet.`}
              </p>
            )
          ) : layout === "list" ? (
            <div>
              <ArtifactHead bin={bin} />
              {shown.map((artifact) => (
                <ArtifactRow key={artifact.number} {...entry(artifact)} showsSnapState />
              ))}
            </div>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-4 p-4">
              {shown.map((artifact) => (
                <Card key={artifact.number} {...entry(artifact)} />
              ))}
            </div>
          )}
          {shown.length > 0 && list.error !== null && connected ? (
            <Stale onRetry={list.retry}>{`${list.error} Showing what was read before.`}</Stale>
          ) : null}
          {shown.length > 0 && shown.length < listTotal && list.error === null ? (
            <ReadMore key={shown.length} onNear={list.readMore} />
          ) : null}
        </ScrollArea>
      )}
      {dropping ? (
        <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-ring bg-background/90 text-sm font-medium">
          Drop the files to add them
        </div>
      ) : null}
      {snapping ? (
        <Suspense>
          <SnapDialog
            environmentId={environmentId}
            madeFor={madeFor}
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
function PageArtifactPanel({
  environmentId,
  number,
  list,
  of,
  place,
  onMove,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly number: number;
  readonly list: ReadonlyArray<Artifact>;
  readonly of: number;
  readonly place: ItemPlace;
  readonly onMove: (artifact: Pick<Artifact, "number">) => void;
  readonly onClose: () => void;
}) {
  const [gone, setGone] = useState<number | null>(null);
  const listed = list.find((entry) => entry.number === number);
  return (
    <PagePanel
      place={place}
      name={gone === number ? null : `${listed ? labelOf(listed) : "Artifact"} ${number}`}
      areaLabel="Open artifact"
      row={`[data-artifact="${number}"]`}
      onClose={onClose}
    >
      <OpenArtifact
        key={number}
        environmentId={environmentId}
        number={number}
        list={list}
        of={of}
        mode={place.narrow ? null : place.mode}
        covers={place.narrow}
        onMode={setOpenMode}
        onMove={onMove}
        onClose={onClose}
        onGone={() => setGone(number)}
      />
    </PagePanel>
  );
}

/** What a new thing is put under: the Project's folder on this server, or just its repository. */
function useMadeFor(environmentId: EnvironmentId, slug: string) {
  const scope = scopeOf(useScope(slug), useProjects());
  const here = scope?.checkouts.filter((folder) => folder.environmentId === environmentId) ?? [];
  const folder = defaultCheckout(here, environmentId);
  const [repositoryKey] = scope?.keys ?? [];
  const madeFor: MadeFor = folder
    ? { projectId: folder.id }
    : repositoryKey === undefined
      ? {}
      : { repositoryKey };
  const where: ArtifactFilter | null =
    scope === null
      ? null
      : {
          projectIds: here.map(({ id }) => id).slice(0, PLACES),
          repositoryKeys: scope.keys.slice(0, PLACES),
        };
  return { madeFor, where };
}

/** The name of the one thread the list shows; the server still knows that of a deleted one. */
function useThreadName(threadId: string | undefined, listed: ReadonlyArray<Artifact>) {
  const shell = useThreadShells(threadId !== undefined).find(({ id }) => id === threadId);
  if (threadId === undefined) return undefined;
  return shell?.title ?? listed[0]?.thread?.title ?? "A thread that is gone";
}

/** The page for one server. */
function ArtifactsOf({
  environmentId,
  serverName,
  connected,
  slug,
  address,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverName: string;
  readonly connected: boolean;
  readonly slug: string;
  readonly address: ProjectSearch;
}) {
  const navigate = useNavigate();
  const open = useOpenItem(slug, address, "artifact");
  const place = useItemPlace(address.artifact === undefined ? null : "artifact");
  const [query, setQuery] = useState("");
  const words = useDebouncedValue(query.trim(), 200);
  const foldersKnown = useAllEnvironmentShellsBootstrapped();
  const { madeFor, where: scoped } = useMadeFor(environmentId, slug);
  const show = address.show ?? "all";
  const { thread } = address;
  // An artifact made again stands once, as its newest version; the others open from it.
  const where: ArtifactFilter = {
    ...(thread === undefined ? (scoped ?? {}) : { threadId: thread as ThreadId }),
    newest: true,
  };
  // Until the folders are known, a Project would look as if it had none here.
  const asked = thread === undefined && scoped !== null && !foldersKnown ? null : environmentId;
  const counts = useArtifactCounts(asked, where);
  // Emptying the bin empties all of it, so it shows all of it, whatever the page is narrowed to.
  const binned = useArtifactCounts(environmentId, { inBin: true });
  const list = useArtifactList(show === "bin" ? environmentId : asked, {
    ...(show === "bin" ? { inBin: true } : where),
    ...(show === "bin" || show === "all" ? {} : { kind: show }),
    ...(words === "" ? {} : { words }),
  });
  const listTotal = total(
    (list.counts ?? []).filter(({ kind }) => show === "all" || show === "bin" || kind === show),
  );
  const threadName = useThreadName(thread, list.artifacts);

  const countOf = (one: Show) =>
    one === "bin"
      ? binned && total(binned)
      : one === "all"
        ? counts && total(counts)
        : counts && (counts.find(({ kind }) => kind === one)?.count ?? 0);
  const go = (search: ProjectSearch, replace = false) =>
    void navigate({
      to: "/products/$projectSlug",
      params: { projectSlug: slug },
      search: { view: "artifacts", env: address.env, ...search },
      replace,
    });
  const choose = (artifact: Pick<Artifact, "number">) => {
    // Near the end of what was read, so the arrows can go on.
    if (
      list.artifacts.findIndex(({ number }) => number === artifact.number) >
      list.artifacts.length - 5
    )
      list.readMore();
    open.choose(artifact);
  };
  const choices: ListChoices = {
    show,
    countOf,
    query,
    onQuery: setQuery,
    onShow: (next) =>
      go(
        {
          show: next === "all" ? undefined : next,
          thread: next === "bin" ? undefined : thread,
          artifact: place?.covers ? undefined : address.artifact,
        },
        true,
      ),
  };

  return (
    <>
      <PageSidebar>
        <ArtifactsSidebar {...choices} />
      </PageSidebar>
      <div className="relative flex min-h-0 flex-1">
        {/* Kept behind an artifact that covers it, so it comes back where it was left. */}
        <div
          {...workspaceAreaProps("products", 1, "List")}
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col outline-none",
            place?.covers && "invisible absolute inset-0",
          )}
        >
          <ArtifactsMain
            {...choices}
            environmentId={environmentId}
            serverName={serverName}
            connected={connected}
            list={list}
            listTotal={listTotal}
            madeFor={madeFor}
            selected={address.artifact}
            onOpen={choose}
            onOpenNew={(number) => {
              setQuery("");
              // The list may show only another kind or one thread, which would hide it.
              open.choose({ number }, { show: undefined, thread: undefined });
            }}
            thread={show === "bin" ? undefined : threadName}
            onAllThreads={() => go({ show: address.show })}
          />
        </div>
        {address.artifact !== undefined && place !== null ? (
          <PageArtifactPanel
            environmentId={environmentId}
            number={address.artifact}
            list={list.artifacts}
            of={listTotal}
            place={place}
            onMove={choose}
            onClose={open.close}
          />
        ) : null}
      </div>
    </>
  );
}

export function ArtifactsPage({
  slug,
  address,
}: {
  readonly slug: string;
  readonly address: ProjectSearch;
}) {
  const { page } = usePageServers(address.env);
  switch (page.state) {
    case "ready":
      return (
        <ArtifactsOf
          key={page.server.id}
          environmentId={page.server.id}
          serverName={page.server.label}
          connected={page.connected}
          slug={slug}
          address={address}
        />
      );
    case "starting":
      return <Waiting />;
    case "none":
      return (
        <Instead title="No server connected" description="Connect a server to see its artifacts." />
      );
    case "away":
      return (
        <Instead
          title={`${page.server.label} is not connected`}
          description="Its artifacts show again when it reconnects."
        />
      );
    case "keeps-none":
      return (
        <p className="p-6 text-sm text-muted-foreground">
          {page.server.label} does not keep artifacts. Update it to Moorage Next to use them.
        </p>
      );
  }
}
