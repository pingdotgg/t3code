import { useGT } from "gt-react";
import { ImageIcon, NotebookPenIcon } from "lucide-react";
import { useState, type ReactElement, type ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDateTimeTimestamp } from "~/timestampFormat";

import { NoteTitleText } from "../../issue/NoteTitleText";
import { issueStatePresentation } from "../../issue/issuePresentation";
import { markdownExcerpt } from "../../pullRequest/pullRequestDetail.logic";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../../ui/preview-card";
import { Separator } from "../../ui/separator";
import type { NotePreviewData, NotePreviewImage } from "./notePreviewData";

function NotePreviewThumbnail({ image }: { image: NotePreviewImage }) {
  const [status, setStatus] = useState<"loading" | "loaded" | "failed">("loading");

  return (
    <div
      role="img"
      aria-label={image.name}
      className="grid size-12 place-items-center overflow-hidden rounded-md bg-muted text-muted-foreground"
    >
      {image.previewUrl && status !== "failed" ? (
        <img
          src={image.previewUrl}
          alt=""
          className={cn("size-full object-cover", status === "loading" && "invisible")}
          onLoad={() => setStatus("loaded")}
          onError={() => setStatus("failed")}
        />
      ) : (
        <ImageIcon aria-hidden className="size-4" />
      )}
    </div>
  );
}

const LEADING_HEADING = /^\s*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/u;

function noteExcerpt(note: NotePreviewData): string {
  const heading = LEADING_HEADING.exec(note.body);
  const body =
    heading !== null && heading[1]!.trim() === note.title.trim()
      ? note.body.slice(heading[0].length)
      : note.body;
  const excerpt = markdownExcerpt(body) ?? "";
  return note.truncated && excerpt !== "" && !excerpt.endsWith("…") ? `${excerpt}…` : excerpt;
}

export function NotePreviewCard({
  note,
  action,
}: {
  note: NotePreviewData;
  action?: ReactNode;
}): ReactElement {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const time = note.sentAt ? formatDateTimeTimestamp(note.sentAt, timestampFormat) : "";
  const excerpt = noteExcerpt(note);
  const state = note.state === null ? null : issueStatePresentation(note.state, "notes");
  const repository = note.repository;
  const hasAction = action != null && typeof action !== "boolean";

  return (
    <div className="min-w-0 space-y-2 p-3">
      <div className="flex items-start gap-1.5">
        <NotebookPenIcon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-(--context-chip-note)"
        />
        <p className="line-clamp-2 text-sm leading-snug font-medium wrap-anywhere text-foreground">
          <NoteTitleText title={note.title} noteKey={note.key} />
        </p>
      </div>
      {state !== null || repository !== null ? (
        <div className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          {state !== null ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              <state.Icon aria-hidden className={`size-3 shrink-0 ${state.toneClassName}`} />
              <span className="truncate">{state.label}</span>
            </span>
          ) : null}
          {state !== null && repository !== null ? <span aria-hidden> · </span> : null}
          {repository !== null ? <span className="truncate font-mono">{repository}</span> : null}
        </div>
      ) : null}
      {excerpt !== "" ? (
        <p className="line-clamp-5 text-xs leading-relaxed wrap-anywhere text-muted-foreground">
          {excerpt}
        </p>
      ) : null}
      {note.images.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5">
          {note.images.map((image) => (
            <li key={image.id}>
              <NotePreviewThumbnail key={image.previewUrl} image={image} />
            </li>
          ))}
        </ul>
      ) : null}
      {time || hasAction ? (
        <>
          <Separator />
          <footer className="flex items-center gap-2 text-xs text-muted-foreground">
            {time && (
              <time dateTime={note.sentAt ?? undefined}>{gt("As sent at {time}", { time })}</time>
            )}
            {hasAction ? <div className="ms-auto shrink-0">{action}</div> : null}
          </footer>
        </>
      ) : null}
    </div>
  );
}

export function NotePreviewHoverCard({
  note,
  action,
  trigger,
}: {
  note: NotePreviewData;
  action?: ReactNode;
  trigger: ReactElement;
}): ReactElement {
  return (
    <PreviewCard>
      <PreviewCardTrigger render={trigger} delay={350} closeDelay={120} />
      <PreviewCardPopup align="center" className="w-80 max-w-[calc(100vw-2rem)]">
        <NotePreviewCard note={note} action={action} />
      </PreviewCardPopup>
    </PreviewCard>
  );
}
