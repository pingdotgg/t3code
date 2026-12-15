/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  MOORAGE_ARTIFACT_COMMENT_MAX_LENGTH,
  type MoorageArtifact,
  type MoorageArtifactComment,
  type MoorageArtifactSpot,
} from "@t3tools/contracts";
import { CheckIcon, MapPinIcon, Undo2Icon, XIcon } from "lucide-react";
import { useState, type MouseEvent } from "react";

import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { ArtifactAge } from "./ArtifactAge";
import { reasonOf, run } from "./change";
import { artifactsEnvironment, useMayChangeArtifacts } from "./data";
import { isDrawnPage } from "./kinds";
import { useMakerName } from "./useMakerName";

/** What is being written, and where it is pinned. It starts again for another artifact. */
export interface CommentDraft {
  readonly placing: boolean;
  readonly spot: MoorageArtifactSpot | null;
  /** How wide a page was where the spot was placed; null on a picture. */
  readonly spotWidth: number | null;
  /** How wide the page is shown now; null on a picture. */
  readonly frameWidth: number | null;
  readonly setPlacing: (placing: boolean) => void;
  readonly setSpot: (spot: MoorageArtifactSpot | null, spotWidth?: number | null) => void;
  readonly setFrameWidth: (width: number) => void;
}

export function useCommentDraft(number: number): CommentDraft {
  const [state, setState] = useState({
    number,
    placing: false,
    spot: null as MoorageArtifactSpot | null,
    spotWidth: null as number | null,
    frameWidth: null as number | null,
  });
  const current =
    state.number === number
      ? state
      : { number, placing: false, spot: null, spotWidth: null, frameWidth: null };
  return {
    ...current,
    setPlacing: (placing) => setState({ ...current, placing }),
    setSpot: (spot, spotWidth = null) => setState({ ...current, spot, spotWidth, placing: false }),
    // Called from a resize observer, which may hold an older render's draft.
    setFrameWidth: (frameWidth) =>
      setState((before) =>
        before.number === number && before.frameWidth === frameWidth
          ? before
          : { ...(before.number === number ? before : current), frameWidth },
      ),
  };
}

/** A comment can be pinned where the artifact is drawn on screen. */
const takesSpots = (artifact: MoorageArtifact) =>
  artifact.kind === "picture" || artifact.kind === "snap" || isDrawnPage(artifact);

/** A page wider or narrower than this by more reflows, and a pin may point elsewhere. */
const WIDTH_SLACK = 8;

/** The width a pin was placed at, when the page is shown at another one now. */
const otherWidthOf = (comment: MoorageArtifactComment, width: number | null) =>
  comment.spotWidth !== undefined &&
  width !== null &&
  Math.abs(comment.spotWidth - width) > WIDTH_SLACK
    ? comment.spotWidth
    : null;

/** Open comments with a spot, numbered in the order they were made. */
const pinnedOf = (comments: ReadonlyArray<MoorageArtifactComment>) =>
  comments.filter((comment) => comment.spot !== null && comment.resolvedAt === null);

const clamp = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000;

function Pin({
  label,
  spot,
  title,
  draft = false,
  elsewhere = false,
}: {
  readonly label: string;
  readonly spot: MoorageArtifactSpot;
  readonly title: string;
  readonly draft?: boolean;
  /** Placed while the page had another width. */
  readonly elsewhere?: boolean;
}) {
  return (
    <span
      role="img"
      aria-label={title}
      style={{ left: `${spot.x * 100}%`, top: `${spot.y * 100}%` }}
      className={cn(
        "pointer-events-auto absolute flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-background text-3xs font-semibold shadow-sm",
        draft
          ? "bg-background text-foreground ring-2 ring-primary"
          : elsewhere
            ? "border-dashed border-primary bg-background text-primary"
            : "bg-primary text-primary-foreground",
      )}
    >
      {label}
    </span>
  );
}

/** The pins over a picture or a page; while a spot is chosen, a click there chooses it. */
export function CommentSpots({
  artifact,
  draft,
}: {
  readonly artifact: MoorageArtifact;
  readonly draft: CommentDraft;
}) {
  const pinned = pinnedOf(artifact.comments ?? []);
  const page = isDrawnPage(artifact);
  const choose = (event: MouseEvent<HTMLDivElement>) => {
    // The picture under it opens large on a click; this click is for the spot.
    event.preventDefault();
    event.stopPropagation();
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;
    draft.setSpot(
      {
        x: clamp((event.clientX - box.left) / box.width),
        y: clamp((event.clientY - box.top) / box.height),
      },
      page ? Math.round(box.width) : null,
    );
  };
  return (
    <div
      ref={(node) => {
        // A page reflows with its width; a picture keeps its spots where they are.
        if (node === null || !page) return;
        const measure = () => draft.setFrameWidth(Math.round(node.clientWidth));
        measure();
        return observeResize(node, measure);
      }}
      aria-hidden={!draft.placing}
      onClick={draft.placing ? choose : undefined}
      className={cn(
        "absolute inset-0",
        draft.placing
          ? "cursor-crosshair bg-primary/5 ring-2 ring-primary ring-inset"
          : "pointer-events-none",
      )}
    >
      {pinned.map((comment, index) => {
        const placedAt = otherWidthOf(comment, draft.frameWidth);
        return (
          <Pin
            key={comment.id}
            label={String(index + 1)}
            spot={comment.spot!}
            title={placedAt === null ? comment.text : `${comment.text}, placed at another width`}
            elsewhere={placedAt !== null}
          />
        );
      })}
      {draft.spot ? <Pin label="+" spot={draft.spot} title="Your comment" draft /> : null}
    </div>
  );
}

function CommentRow({
  environmentId,
  comment,
  pin,
  placedAt,
  mayChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly comment: MoorageArtifactComment;
  readonly pin: number | null;
  /** The width its pin was placed at, when the page is shown at another one. */
  readonly placedAt: number | null;
  readonly mayChange: boolean;
}) {
  const by = useMakerName(environmentId, comment);
  const resolved = comment.resolvedAt !== null;
  const resolve = async () => {
    const result = await run(artifactsEnvironment.resolveComment, {
      environmentId,
      input: { id: comment.id, resolved: !resolved },
    });
    if (result._tag === "Failure")
      toastManager.add({
        type: "error",
        title: resolved ? "The comment was not opened again" : "The comment was not resolved",
        description: reasonOf(squashAtomCommandFailure(result)),
      });
  };
  return (
    <li className={cn("flex gap-2.5 py-2.5", resolved && "text-muted-foreground")}>
      <span
        className={cn(
          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-3xs font-semibold",
          pin === null ? "bg-muted" : "bg-primary text-primary-foreground",
        )}
      >
        {pin ?? ""}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-xs text-muted-foreground">
          {by} · <ArtifactAge at={comment.madeAt} full />
          {comment.spot !== null && pin === null ? " · on a spot" : null}
          {pin !== null && placedAt !== null
            ? ` · pinned when the page was ${placedAt} px wide, so it may point elsewhere now`
            : null}
        </p>
        <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{comment.text}</p>
      </div>
      {mayChange ? (
        <Button size="sm" variant="ghost-muted" onClick={() => void resolve()}>
          {resolved ? <Undo2Icon /> : <CheckIcon />}
          {resolved ? "Reopen" : "Resolve"}
        </Button>
      ) : null}
    </li>
  );
}

/** What people and agents wrote on this version, and a box to write more. */
export function ArtifactComments({
  environmentId,
  artifact,
  draft,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  readonly draft: CommentDraft;
}) {
  const mayChange = useMayChangeArtifacts(environmentId);
  const [text, setText] = useState({ number: artifact.number, value: "" });
  const [showResolved, setShowResolved] = useState(false);
  const [sending, setSending] = useState(false);
  const { comments } = artifact;
  if (comments === undefined) return null;
  const value = text.number === artifact.number ? text.value : "";
  const open = comments.filter((comment) => comment.resolvedAt === null);
  const resolved = comments.filter((comment) => comment.resolvedAt !== null);
  const pinned = pinnedOf(comments);
  const writable = mayChange && artifact.removedAt === null;

  const send = async () => {
    setSending(true);
    const result = await run(artifactsEnvironment.addComment, {
      environmentId,
      input: {
        number: artifact.number,
        text: value.trim(),
        ...(draft.spot === null ? {} : { spot: draft.spot }),
        ...(draft.spot === null || draft.spotWidth === null ? {} : { spotWidth: draft.spotWidth }),
      },
    });
    setSending(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: "The comment was not added",
        description: reasonOf(squashAtomCommandFailure(result)),
      });
      return;
    }
    setText({ number: artifact.number, value: "" });
    draft.setSpot(null);
  };

  const rows = (shown: ReadonlyArray<MoorageArtifactComment>) =>
    shown.map((comment) => {
      const at = pinned.indexOf(comment);
      return (
        <CommentRow
          key={comment.id}
          environmentId={environmentId}
          comment={comment}
          pin={at < 0 ? null : at + 1}
          placedAt={otherWidthOf(comment, draft.frameWidth)}
          mayChange={writable}
        />
      );
    });

  return (
    <section aria-label="Comments" className="border-t px-4 py-4 @lg/item:px-5">
      <h3 className="text-sm font-semibold">
        Comments
        {open.length > 0 ? <span className="text-muted-foreground"> {open.length}</span> : null}
      </h3>
      {open.length > 0 ? <ul className="divide-y">{rows(open)}</ul> : null}
      {resolved.length > 0 ? (
        <>
          <Button
            size="sm"
            variant="ghost-muted"
            className="-ml-2"
            onClick={() => setShowResolved(!showResolved)}
          >
            {showResolved ? "Hide resolved" : `Show ${resolved.length} resolved`}
          </Button>
          {showResolved ? <ul className="divide-y">{rows(resolved)}</ul> : null}
        </>
      ) : null}
      {writable ? (
        <form
          className="mt-3 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            // A click that missed the artifact leaves it placing; the comment waits for its spot.
            if (value.trim() !== "" && !sending && !draft.placing) void send();
          }}
        >
          <Textarea
            aria-label="Comment"
            placeholder={draft.spot ? "Comment on this spot" : "Comment on it"}
            maxLength={MOORAGE_ARTIFACT_COMMENT_MAX_LENGTH}
            value={value}
            onChange={(event) => setText({ number: artifact.number, value: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            {takesSpots(artifact) ? (
              draft.spot ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost-muted"
                  onClick={() => draft.setSpot(null)}
                >
                  <XIcon />
                  Remove the pin
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant={draft.placing ? "outline" : "ghost-muted"}
                  aria-pressed={draft.placing}
                  onClick={() => draft.setPlacing(!draft.placing)}
                >
                  <MapPinIcon />
                  {draft.placing ? "Click a spot above" : "Pin to a spot"}
                </Button>
              )
            ) : null}
            <Button
              type="submit"
              size="sm"
              variant="outline"
              className="ml-auto"
              disabled={value.trim() === "" || sending || draft.placing}
            >
              Comment
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}
