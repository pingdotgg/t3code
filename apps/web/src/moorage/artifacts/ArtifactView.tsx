/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useNavigate } from "@tanstack/react-router";
import {
  BugIcon,
  ExternalLinkIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PencilIcon,
  PlayIcon,
  SquareIcon,
  Trash2Icon,
} from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { requestConfirmDialog } from "~/confirmDialog";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import type { OpenMode } from "../panel/openMode";
import { PanelHeader } from "../panel/PanelHeader";
import { useOpenThreadNamed } from "../panel/openThreadNamed";
import { pretend } from "../panel/pretend";
import { itemName, projectItem } from "../panel/workItem";
import { WorkItemWhere } from "../panel/WorkItemWhere";
import type { WorkRowView } from "../products/model";
import { useProject } from "../products/store";
import { KIND_ICON } from "../shared/look";
import { labelOf, projectOf, type Artifact, type NoteNode } from "./sample";
import { changeArtifact, removeArtifact, useArtifact } from "./store";

// T3 Code's viewers, its drawing tools and its editor load only when something is opened.
const ArtifactContent = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./ArtifactContent").then((module) => ({ default: module.ArtifactContent })),
  ),
);
const NoteEditor = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./NoteEditor").then((module) => ({ default: module.NoteEditor })),
  ),
);
const SnapDialog = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./SnapDialog").then((module) => ({ default: module.SnapDialog })),
  ),
);

interface Strip {
  readonly title: string;
  readonly note: string;
  readonly actions: ReactNode;
}

const SendToThread = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./thread/SendToThread").then((module) => ({ default: module.SendToThread })),
  ),
);

const Send = ({ onClick }: { readonly onClick: () => void }) => (
  <Button size="sm" variant="outline" onClick={onClick}>
    <MessageSquarePlusIcon />
    Send to a thread
  </Button>
);

/** What happens now, and the buttons for it. */
function stripOf(
  artifact: Artifact,
  name: string,
  row: WorkRowView | undefined,
  onSend: () => void,
): Strip {
  const send = <Send onClick={onSend} />;
  if (artifact.running !== undefined)
    return {
      title: artifact.running ? "It is running" : "It is stopped",
      note: artifact.running
        ? "You can open it on any of your devices until you stop it."
        : "Start it to open it.",
      actions: artifact.running ? (
        <>
          <Button size="sm" variant="outline" onClick={() => pretend(`Opened ${name}`)}>
            <ExternalLinkIcon />
            Open in browser
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => changeArtifact(artifact.number, { running: false })}
          >
            <SquareIcon />
            Stop
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          onClick={() => changeArtifact(artifact.number, { running: true })}
        >
          <PlayIcon />
          Start
        </Button>
      ),
    };
  if (artifact.kind === "website")
    return { title: "It is always open", note: "No program has to run for it.", actions: send };
  if (artifact.kind === "snap")
    return {
      title: "Nobody works on it yet",
      note: "Send it to a thread, or file a Bug from it.",
      actions: (
        <>
          {send}
          <Button size="sm" variant="outline" onClick={() => pretend(`Filed a Bug from ${name}`)}>
            <BugIcon />
            File a Bug
          </Button>
        </>
      ),
    };
  if (artifact.kind === "note")
    return {
      title: "Agents can read this note",
      note: "Every agent that works in this Project finds it.",
      actions: (
        <>
          {send}
          <Button size="sm" variant="outline" onClick={() => pretend(`Made a Story from ${name}`)}>
            <KIND_ICON.story />
            Make a Story
          </Button>
        </>
      ),
    };
  const line = artifact.item?.line;
  const proves = line === undefined ? undefined : row?.detail?.acceptance[line - 1];
  if (row && proves)
    return { title: `Shows that ${itemName(row)} works`, note: `“${proves}”`, actions: send };
  return row
    ? { title: `Made for ${itemName(row)}`, note: row.title, actions: send }
    : { title: "Nothing for you to do", note: "It belongs to no Work Item.", actions: send };
}

/** A note's name is written right where it stands. */
function NoteTitle({ artifact }: { readonly artifact: Artifact }) {
  return (
    <input
      aria-label="Name of the note"
      placeholder="Name of the note"
      autoFocus={artifact.title === "New note"}
      onFocus={(event) => {
        if (artifact.title === "New note") event.target.select();
      }}
      value={artifact.title}
      onChange={(event) => changeArtifact(artifact.number, { title: event.target.value })}
      onBlur={() => {
        if (artifact.title.trim() === "") changeArtifact(artifact.number, { title: "New note" });
      }}
      className="w-full min-w-0 rounded-sm bg-transparent text-xl leading-snug font-semibold outline-none placeholder:text-placeholder focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    />
  );
}

function usePlaces(artifact: Artifact, row: WorkRowView | undefined) {
  const navigate = useNavigate();
  const openThread = useOpenThreadNamed();
  const { thread } = artifact;
  return [
    ...(thread
      ? [
          {
            key: "thread",
            icon: MessageSquareIcon,
            label: "Thread",
            title: thread,
            onOpen: () => openThread(thread),
          },
        ]
      : []),
    ...(row
      ? [
          {
            key: "item",
            icon: KIND_ICON[row.kind],
            label: itemName(row).split(" ")[0]!,
            title: `${row.number} ${row.title}`,
            onOpen: () =>
              void navigate({
                to: "/products/$projectSlug",
                params: { projectSlug: row.project.slug },
                search: { item: row.number },
              }),
          },
        ]
      : []),
  ];
}

/**
 * One artifact, the same wherever it stands: beside a list, over it, in a window, or in a thread's
 * right panel. Its host decides what each size means there.
 */
export function ArtifactView({
  artifact: given,
  list,
  mode = null,
  covers = false,
  onMode = () => undefined,
  onMove,
  onClose,
}: {
  readonly artifact: Artifact;
  /** The list it was opened from, as the person sees it: the arrows walk this. */
  readonly list: ReadonlyArray<Artifact>;
  /** Null where there is no room for another size. */
  readonly mode?: OpenMode | null;
  /** It stands in the place of the list, so its way out is back to it. */
  readonly covers?: boolean;
  readonly onMode?: (mode: OpenMode) => void;
  readonly onMove: (artifact: Artifact) => void;
  readonly onClose: () => void;
}) {
  // The host may hold it as it was before an edit.
  const artifact = useArtifact(given.number) ?? given;
  const { number, kind, file, facts = [] } = artifact;
  // A Snap is named after its words, unless somebody gave it a name of its own.
  const words = artifact.words === artifact.title ? undefined : artifact.words;
  const project = useProject(projectOf(artifact));
  const row = project && projectItem(project, artifact.item?.number);
  const places = usePlaces(artifact, row);
  const [drawing, setDrawing] = useState(false);
  const [sending, setSending] = useState(false);
  const index = list.findIndex((entry) => entry.number === number);
  const previous = list[index - 1];
  const next = index < 0 ? undefined : list[index + 1];
  const name = `${labelOf(artifact)} ${number}`;
  const now = stripOf(artifact, name, row, () => setSending(true));

  const remove = async () => {
    const question = `Remove “${artifact.title}”?\nThis can't be undone.`;
    const sure = await (requestConfirmDialog(question, { variant: "destructive" }) ??
      window.confirm(question));
    if (!sure) return;
    onClose();
    removeArtifact(artifact);
  };

  return (
    <article aria-label={name} className="@container/item h-full min-h-0 bg-background">
      <div className="mx-auto flex h-full max-w-5xl flex-col @min-[64.5rem]/item:border-x">
        <PanelHeader
          project={project?.name ?? ""}
          name={name}
          noun="artifact"
          position={index < 0 || list.length < 2 ? null : { at: index + 1, of: list.length }}
          onPrevious={previous && (() => onMove(previous))}
          onNext={next && (() => onMove(next))}
          mode={mode}
          covers={covers}
          onMode={onMode}
          onClose={onClose}
        />
        <div
          key={number}
          className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
        >
          <header className="px-4 pt-1 pb-4 @lg/item:px-5">
            {kind === "note" ? (
              <NoteTitle artifact={artifact} />
            ) : (
              <h2 className="text-xl leading-snug font-semibold [overflow-wrap:anywhere]">
                {artifact.title}
              </h2>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground sm:text-xs">
              {artifact.running ? <Badge variant="success">Running</Badge> : null}
              <span>By {artifact.by === "You" ? "you" : artifact.by}</span>
              <span>{artifact.age === "now" ? "Just now" : `${artifact.age} ago`}</span>
              <span>{artifact.size}</span>
            </div>
          </header>
          <section
            aria-label="What happens now"
            className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-y bg-muted px-4 py-3 @lg/item:px-5"
          >
            <div className="min-w-0 flex-[1_1_14rem]">
              <p className="text-sm font-semibold">{now.title}</p>
              <p className="text-sm text-muted-foreground">{now.note}</p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">{now.actions}</div>
          </section>
          <section aria-label={labelOf(artifact)} className="px-4 py-4 @lg/item:px-5">
            <Suspense fallback={<div className="h-64" />}>
              {kind === "note" ? (
                <NoteEditor
                  initial={artifact.note ?? EMPTY_NOTE}
                  onChange={(note) => changeArtifact(number, { note })}
                />
              ) : (
                <ArtifactContent artifact={artifact} list={list} onEscape={onClose} />
              )}
            </Suspense>
          </section>
          {words || facts.length > 0 ? (
            <dl className="mx-4 mb-4 grid grid-cols-[5.75rem_1fr] gap-y-2 text-sm @lg/item:mx-5">
              {[...(words ? [[artifact.by, words] as const] : []), ...facts].map(
                ([label, value]) => (
                  <div key={label} className="contents">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="[overflow-wrap:anywhere]">{value}</dd>
                  </div>
                ),
              )}
            </dl>
          ) : null}
          {places.length > 0 ? (
            <div className="border-t px-4 py-4 @lg/item:px-5">
              <WorkItemWhere places={places} />
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2 border-t px-4 py-4 @lg/item:px-5">
            {file && (kind === "picture" || kind === "snap") ? (
              <Button size="sm" variant="ghost-muted" onClick={() => setDrawing(true)}>
                <PencilIcon />
                {kind === "snap" ? "Change it" : "Draw on it"}
              </Button>
            ) : null}
            <Button size="sm" variant="ghost-muted" onClick={() => void remove()}>
              <Trash2Icon />
              Remove
            </Button>
          </div>
        </div>
      </div>
      {sending ? (
        <Suspense>
          <SendToThread artifact={artifact} open onOpenChange={setSending} />
        </Suspense>
      ) : null}
      {drawing ? (
        <Suspense>
          <SnapDialog
            from={artifact}
            project={projectOf(artifact)}
            onClose={() => setDrawing(false)}
            onSaved={(saved) => {
              setDrawing(false);
              if (saved !== number) onMove({ ...artifact, number: saved });
            }}
          />
        </Suspense>
      ) : null}
    </article>
  );
}

const EMPTY_NOTE: NoteNode = { type: "doc", content: [{ type: "paragraph" }] };
