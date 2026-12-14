/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { PackageIcon, XIcon } from "lucide-react";

import { ContextChip, ContextChipAction, ContextChipLabel } from "~/components/ContextChip";
import { ContextChipShell } from "~/components/contextChipParts";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { Picture } from "../Scenes";
import { openThreadArtifact } from "./openArtifact";
import { ARTIFACT_CONTEXT, referredArtifact } from "./reference";

function useShownThread() {
  const target = useThreadRouteTarget();
  const draft = useComposerDraftStore((store) =>
    target?.kind === "draft" ? store.getDraftSession(target.draftId) : null,
  );
  if (target?.kind === "server") return target.threadRef;
  return draft ? { environmentId: draft.environmentId, threadId: draft.threadId } : null;
}

/**
 * A website or note in a message, drawn the way T3 Code draws a thread in one. Anything that is one
 * file is attached, and T3 Code draws its own chip.
 */
export function ArtifactChip({
  contextId,
  label,
  copyMarkdown,
  onRemove,
}: {
  readonly contextId: string;
  readonly label: string;
  readonly copyMarkdown?: string;
  readonly onRemove?: (() => void) | undefined;
}) {
  const threadRef = useShownThread();
  const artifact = referredArtifact(contextId);
  if (artifact === undefined)
    return <ContextChipShell state="unresolved" icon={<PackageIcon />} label={label} />;
  return (
    <ContextChip kind="thread" data-markdown-copy={copyMarkdown}>
      <Picture
        artifact={artifact}
        className="h-[1em] w-[1.5em] shrink-0 self-center rounded-xs border"
      />
      <SharedTooltipTrigger
        label={`${artifact.title}. Only its name: an agent does not get it yet.`}
        render={
          <button
            type="button"
            className="min-w-0 cursor-pointer rounded-sm outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={() => threadRef && openThreadArtifact(threadRef, artifact)}
          />
        }
      >
        <ContextChipLabel>{artifact.title}</ContextChipLabel>
      </SharedTooltipTrigger>
      {onRemove ? (
        <ContextChipAction aria-label={`Remove ${artifact.title}`} onClick={onRemove}>
          <XIcon aria-hidden />
        </ContextChipAction>
      ) : null}
    </ContextChip>
  );
}

/** The chip for a reference to an artifact, or null for any other kind of reference. */
export const artifactChip = (kind: string, props: React.ComponentProps<typeof ArtifactChip>) =>
  kind === ARTIFACT_CONTEXT ? <ArtifactChip {...props} /> : null;

/** The same chip where nothing in it may be pressed. */
export function InertArtifactChip({ contextId, label }: { contextId: string; label: string }) {
  const artifact = referredArtifact(contextId);
  return (
    <ContextChipShell
      kind="thread"
      icon={
        artifact ? (
          <Picture
            artifact={artifact}
            className="h-[1em] w-[1.5em] shrink-0 self-center rounded-xs border"
          />
        ) : (
          <PackageIcon />
        )
      }
      label={label}
    />
  );
}
