/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import type { ChatMessage } from "~/types";
import { ArtifactPicture } from "../ArtifactPicture";
import { useMadeInRun } from "../data";
import { isPicture, lookOf, type Artifact } from "../kinds";
import { dragArtifact, openThreadArtifact } from "./openArtifact";

const IN_ONE_LINE = 4;

const TILE =
  "min-w-0 cursor-pointer overflow-hidden rounded-lg border bg-card text-left text-card-foreground outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

interface ItemProps {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly onOpen: () => void;
}

/** A picture or Snap at the size and in the frame of an image attached to a message with text. */
function Thumbnail({ environmentId, artifact, onOpen }: ItemProps) {
  return (
    <SharedTooltipTrigger
      label={artifact.title}
      side="top"
      render={
        <button
          type="button"
          aria-label={artifact.title}
          {...dragArtifact(environmentId, artifact)}
          onClick={onOpen}
          className="flex aspect-[4/3] w-[101px] cursor-pointer overflow-hidden rounded-lg border border-border/80 bg-background/70 outline-none hover:border-ring focus-visible:border-ring"
        />
      }
    >
      <ArtifactPicture
        environmentId={environmentId}
        artifact={artifact}
        className="size-full transform-gpu"
      />
    </SharedTooltipTrigger>
  );
}

/** Anything else, as a compact card with its kind and name. */
function Card({ environmentId, artifact, onOpen }: ItemProps) {
  const { icon: Icon, label } = lookOf(artifact);
  return (
    <button
      type="button"
      {...dragArtifact(environmentId, artifact)}
      onClick={onOpen}
      className={cn(TILE, "flex items-center gap-2 px-2.5 py-2 text-xs")}
    >
      <Icon aria-label={label} className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
    </button>
  );
}

/** Whether the conversation leaves it out: it draws pages and pictures in a reply by itself. */
const isLeftOut = (
  { madeBy, kind, messageId, attachmentId, file }: Artifact,
  { id, text }: ChatMessage,
) =>
  madeBy.type === "agent" &&
  (messageId === null ? kind !== "page" : attachmentId !== null && messageId === id) &&
  !(file !== null && text.includes(file.name));

/** Under an agent's finished reply: what that reply made and the conversation does not show yet. */
export function MadeHere({
  threadRef,
  message,
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly message: ChatMessage;
}) {
  const artifacts = useMadeInRun(threadRef, message.runId, message.createdAt);
  const [all, setAll] = useState(false);
  if (threadRef === null || artifacts.length === 0) return null;
  const made = artifacts.filter((artifact) => isLeftOut(artifact, message));
  if (made.length === 0) return null;

  const long = made.length > IN_ONE_LINE;
  const shown = long && !all ? made.slice(0, IN_ONE_LINE - 1) : made;
  const pictures = shown.filter(isPicture);
  const cards = shown.filter((artifact) => !isPicture(artifact));
  const folded = long && !all;
  const { environmentId } = threadRef;
  return (
    <div className="@container/made mt-3 space-y-1.5 @xl/made:space-y-2">
      {pictures.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {pictures.map((artifact) => (
            <Thumbnail
              key={artifact.number}
              environmentId={environmentId}
              artifact={artifact}
              onOpen={() => openThreadArtifact(threadRef, artifact)}
            />
          ))}
        </div>
      ) : null}
      {cards.length > 0 || folded ? (
        <div
          className={cn(
            "grid gap-1.5 @xl/made:gap-2",
            cards.length + (folded ? 1 : 0) === 1
              ? "max-w-sm"
              : "@md/made:grid-cols-2 @xl/made:grid-cols-3",
          )}
        >
          {cards.map((artifact) => (
            <Card
              key={artifact.number}
              environmentId={environmentId}
              artifact={artifact}
              onOpen={() => openThreadArtifact(threadRef, artifact)}
            />
          ))}
          {folded ? (
            <button
              type="button"
              aria-expanded={false}
              onClick={() => setAll(true)}
              className={cn(
                TILE,
                "flex min-h-9 items-center justify-center gap-1.5 text-xs text-muted-foreground hover:text-foreground",
              )}
            >
              {made.length - shown.length} more
              <ChevronDownIcon aria-hidden className="size-3.5" />
            </button>
          ) : null}
        </div>
      ) : null}
      {long && all ? (
        <Button size="xs" variant="ghost-muted" onClick={() => setAll(false)}>
          <ChevronUpIcon />
          Show less
        </Button>
      ) : null}
    </div>
  );
}
