/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { repositoryKey } from "@t3tools/client-runtime/moorage-repositories";
import type { EnvironmentId, MoorageArtifact } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  CheckIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PencilIcon,
  RotateCcwIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import { lazy, Suspense, useState } from "react";

import { Button } from "~/components/ui/button";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import type { OpenMode } from "../panel/openMode";
import { PanelHeader } from "../panel/PanelHeader";
import { WorkItemWhere } from "../panel/WorkItemWhere";
import { useProducts } from "../products/store";
import { ArtifactAge } from "./ArtifactAge";
import { ArtifactComments, CommentSpots, useCommentDraft } from "./ArtifactComments";
import { ArtifactShare } from "./ArtifactShare";
import { ArtifactVersions } from "./ArtifactVersions";
import { bringBack, remove, setFixed } from "./change";
import { useMayChangeArtifacts } from "./data";
import { readFile } from "./files";
import {
  isPicture,
  isSendable,
  labelOf,
  NEW_NOTE,
  sizeOf,
  type Artifact,
  type Kind,
} from "./kinds";
import { useNoteDraft } from "./noteDraft";
import { useMakerName } from "./useMakerName";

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
const SendToThread = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./thread/SendToThread").then((module) => ({ default: module.SendToThread })),
  ),
);

/** What happens now, for one that is not in the bin. */
const NOW: Partial<Record<Kind, string>> = {
  snap: "Let an agent look at it",
  note: "Agents don't see this note by themselves",
  website: "Try it here or in a new tab",
};

interface NoteTitleProps {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
}

/** A note's name is written right where it stands. */
function NoteTitle({ environmentId, artifact }: NoteTitleProps) {
  const {
    draft,
    state: { title },
  } = useNoteDraft(environmentId, artifact);
  return (
    <input
      aria-label="Name of the note"
      placeholder="Name of the note"
      maxLength={255}
      autoFocus={title === NEW_NOTE}
      onFocus={(event) => {
        if (title === NEW_NOTE) event.target.select();
      }}
      value={title}
      onChange={(event) => draft.write({ title: event.target.value })}
      onBlur={() => {
        if (title.trim() === "") draft.write({ title: NEW_NOTE });
      }}
      className="w-full min-w-0 rounded-sm bg-transparent text-xl leading-snug font-semibold outline-none placeholder:text-placeholder focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    />
  );
}

/** The thread it was made in. One that was deleted is named, and leads nowhere. */
function useThreadPlace(environmentId: EnvironmentId, { thread }: Artifact) {
  const navigate = useNavigate();
  if (thread === null) return [];
  const { id: threadId, title, exists } = thread;
  return [
    {
      key: "thread",
      icon: MessageSquareIcon,
      label: "Thread",
      title: title ?? (exists ? "A thread" : "A thread that was deleted"),
      ...(exists
        ? {
            onOpen: () =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId, threadId },
              }),
          }
        : title === null
          ? {}
          : { aside: <span className="text-muted-foreground">Deleted</span> }),
    },
  ];
}

/** The name of the Project whose repository it belongs to. */
function useProjectName({ repositoryKey: key }: Artifact) {
  const projects = useProducts().flatMap((product) => product.projects);
  return key === null
    ? ""
    : (projects.find((project) => repositoryKey(project.repository) === key)?.name ?? "");
}

/**
 * One artifact, the same wherever it stands: beside a list, over it, in a window, or in a thread's
 * right panel. Its host decides what each size means there.
 */
export function ArtifactView({
  environmentId,
  artifact,
  list,
  of,
  mode = null,
  covers = false,
  onMode = () => undefined,
  onMove,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  /** The list it was opened from, as the person sees it: the arrows walk this. */
  readonly list: ReadonlyArray<Artifact>;
  /** How long the whole list is, also where only its first part was read. */
  readonly of: number;
  /** Null where there is no room for another size. */
  readonly mode?: OpenMode | null;
  /** It stands in the place of the list, so its way out is back to it. */
  readonly covers?: boolean;
  readonly onMode?: (mode: OpenMode) => void;
  readonly onMove: (artifact: Pick<Artifact, "number">) => void;
  readonly onClose: () => void;
}) {
  const { number, kind, file, facts, removedAt } = artifact;
  const inBin = removedAt !== null;
  // A Snap is named after its words, unless somebody gave it a name of its own.
  const words = artifact.words === artifact.title ? "" : artifact.words;
  const project = useProjectName(artifact);
  const places = useThreadPlace(environmentId, artifact);
  const by = useMakerName(environmentId, artifact);
  const mayChange = useMayChangeArtifacts(environmentId);
  // The picture is read when its drawing tools are asked for; the dialog waits for it.
  const [drawing, setDrawing] = useState<Promise<globalThis.File | null> | null>(null);
  const [sending, setSending] = useState(false);
  const commentDraft = useCommentDraft(number);
  const index = list.findIndex((entry) => entry.number === number);
  const previous = list[index - 1];
  const next = index < 0 ? undefined : list[index + 1];
  const name = `${labelOf(artifact)} ${number}`;
  const writable = kind === "note" && !inBin && mayChange;
  // Undefined for anything but a Snap, and on a server from before Snaps could be fixed.
  const fixed = kind === "snap" ? artifact.fixed : undefined;

  return (
    <article aria-label={name} className="@container/item h-full min-h-0 bg-background">
      <div className="mx-auto flex h-full max-w-5xl flex-col @min-[64.5rem]/item:border-x">
        <PanelHeader
          project={project}
          name={name}
          noun="artifact"
          position={index < 0 || of < 2 ? null : { at: index + 1, of }}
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
            {writable ? (
              <NoteTitle environmentId={environmentId} artifact={artifact} />
            ) : (
              <h2 className="text-xl leading-snug font-semibold [overflow-wrap:anywhere]">
                {artifact.title}
              </h2>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground sm:text-xs">
              <span>By {by === "You" ? "you" : by}</span>
              <span className="first-letter:uppercase">
                <ArtifactAge at={artifact.madeAt} full />
              </span>
              <span>{sizeOf(artifact)}</span>
            </div>
          </header>
          <section
            aria-label="What happens now"
            className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-y bg-muted px-4 py-3 @lg/item:px-5"
          >
            <div className="min-w-0 flex-[1_1_14rem]">
              <p className="text-sm font-semibold">
                {inBin
                  ? "It is in the bin"
                  : fixed
                    ? "It is fixed"
                    : (NOW[kind] ?? "Nothing for you to do")}
              </p>
              <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {inBin
                  ? "Bring it back to change it or to use it."
                  : fixed
                    ? fixed.what || "Nobody said what fixed it."
                    : isSendable(artifact)
                      ? "An agent gets it when you send it to a thread."
                      : "It runs on its own, apart from your sign-in and Moorage Next's data."}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              <ArtifactShare environmentId={environmentId} artifact={artifact} />
              {!inBin && mayChange && fixed !== undefined ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void setFixed(environmentId, artifact, fixed === null ? { what: "" } : null)
                  }
                >
                  {fixed === null ? <CheckIcon /> : <RotateCcwIcon />}
                  {fixed === null ? "Mark fixed" : "Reopen"}
                </Button>
              ) : null}
              {!inBin ? (
                isSendable(artifact) ? (
                  <Button size="sm" variant="outline" onClick={() => setSending(true)}>
                    <MessageSquarePlusIcon />
                    Send to a thread
                  </Button>
                ) : null
              ) : mayChange ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void bringBack(environmentId, artifact)}
                >
                  <Undo2Icon />
                  Bring back
                </Button>
              ) : null}
            </div>
          </section>
          <section aria-label={labelOf(artifact)} className="px-4 py-4 @lg/item:px-5">
            <Suspense fallback={<div className="h-64" />}>
              {kind === "note" ? (
                <NoteEditor
                  environmentId={environmentId}
                  artifact={artifact}
                  readOnly={!writable}
                />
              ) : (
                <ArtifactContent
                  key={`${number}:${file?.name}`}
                  environmentId={environmentId}
                  artifact={artifact}
                  list={list}
                  onEscape={onClose}
                  spots={
                    artifact.comments === undefined ? undefined : (
                      <CommentSpots artifact={artifact} draft={commentDraft} />
                    )
                  }
                />
              )}
            </Suspense>
          </section>
          <ArtifactVersions
            environmentId={environmentId}
            artifact={artifact}
            onMove={onMove}
            onEscape={onClose}
          />
          {words || facts.length > 0 ? (
            <dl className="mx-4 mb-4 grid grid-cols-[5.75rem_1fr] gap-y-2 text-sm @lg/item:mx-5">
              {[...(words ? [[by, words] as const] : []), ...facts].map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="[overflow-wrap:anywhere]">{value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          <ArtifactComments
            environmentId={environmentId}
            artifact={artifact}
            draft={commentDraft}
          />
          {places.length > 0 ? (
            <div className="border-t px-4 py-4 @lg/item:px-5">
              <WorkItemWhere places={places} />
            </div>
          ) : null}
          {mayChange && !inBin ? (
            <div className="flex flex-wrap gap-2 border-t px-4 py-4 @lg/item:px-5">
              {file && isPicture(artifact) ? (
                <Button
                  size="sm"
                  variant="ghost-muted"
                  onClick={() => setDrawing(readFile({ environmentId, artifact }))}
                >
                  <PencilIcon />
                  {kind === "snap" ? "Change it" : "Draw on it"}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost-muted"
                onClick={() =>
                  void remove(environmentId, artifact).then((removed) => removed && onClose())
                }
              >
                <Trash2Icon />
                Remove
              </Button>
            </div>
          ) : null}
        </div>
      </div>
      {sending ? (
        <Suspense>
          <SendToThread sent={{ environmentId, artifact }} onClose={() => setSending(false)} />
        </Suspense>
      ) : null}
      {drawing ? (
        <Suspense>
          <SnapDialog
            environmentId={environmentId}
            from={{ artifact, picture: drawing }}
            onClose={() => setDrawing(null)}
            onSaved={(saved) => {
              setDrawing(null);
              if (saved !== number) onMove({ number: saved });
            }}
          />
        </Suspense>
      ) : null}
    </article>
  );
}
