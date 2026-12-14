/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import type { ChatMessage } from "~/types";
import { ArtifactPicture } from "../ArtifactPicture";
import { useMadeInRun } from "../data";
import { lookOf, type Artifact } from "../kinds";
import { dragArtifact, openThreadArtifact } from "./openArtifact";

const IN_ONE_LINE = 4;

const TILE =
  "min-w-0 cursor-pointer overflow-hidden rounded-lg border bg-card text-left text-card-foreground outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** A row on a narrow screen and for a single item, a small tile beside others on a wide one. */
function Tile({
  environmentId,
  artifact,
  alone,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly alone: boolean;
  readonly onOpen: () => void;
}) {
  const { icon: Icon, label } = lookOf(artifact);
  return (
    <button
      type="button"
      {...dragArtifact(environmentId, artifact)}
      onClick={onOpen}
      className={cn(TILE, "flex items-center", !alone && "@xl/made:block")}
    >
      <ArtifactPicture
        environmentId={environmentId}
        artifact={artifact}
        className={cn(
          "h-11 w-16 shrink-0 border-r",
          !alone &&
            "@xl/made:aspect-[16/10] @xl/made:h-auto @xl/made:w-full @xl/made:border-r-0 @xl/made:border-b",
        )}
      />
      <span className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-xs">
        <Icon aria-label={label} className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
      </span>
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
  return (
    <div className="@container/made mt-3">
      <div
        className={cn(
          "grid gap-1.5 @xl/made:gap-2",
          made.length === 1
            ? "max-w-sm"
            : made.length < IN_ONE_LINE
              ? "@xl/made:grid-cols-3"
              : "@md/made:grid-cols-2 @xl/made:grid-cols-4",
        )}
      >
        {shown.map((artifact) => (
          <Tile
            key={artifact.number}
            environmentId={threadRef.environmentId}
            artifact={artifact}
            alone={made.length === 1}
            onOpen={() => openThreadArtifact(threadRef, artifact)}
          />
        ))}
        {long && !all ? (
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
      {long && all ? (
        <Button size="xs" variant="ghost-muted" className="mt-1.5" onClick={() => setAll(false)}>
          <ChevronUpIcon />
          Show less
        </Button>
      ) : null}
    </div>
  );
}
