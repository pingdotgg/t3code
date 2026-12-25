import type { Artifact, ArtifactVersion } from "@t3tools/contracts/artifacts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { clampReviewCommentText } from "@t3tools/shared/reviewCommentFormat";

import { useComposerDraftStore } from "~/composerDraftStore";
import { randomUUID } from "~/lib/utils";

const MAX_QUOTE_CHARS = 8_000;

/**
 * Puts the selected part into the thread's message box as a quote, so the person says what to
 * change and the agent knows which artifact, version and passage they mean.
 */
export function quoteArtifact(
  threadRef: ScopedThreadRef,
  artifact: Pick<Artifact, "id" | "title">,
  version: Pick<ArtifactVersion, "version" | "fileName">,
  quote: string,
) {
  const diff = clampReviewCommentText(quote.trim(), MAX_QUOTE_CHARS);
  useComposerDraftStore.getState().addReviewComment(threadRef, {
    id: randomUUID(),
    sectionId: `file:${version.fileName}`,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- stored in the record sent to the agent
    sectionTitle: `Artifact ${artifact.id}, version ${version.version}`,
    filePath: version.fileName,
    startIndex: 0,
    endIndex: Math.max(0, diff.split("\n").length - 1),
    rangeLabel: `v${version.version}`,
    text: "",
    diff,
    fenceLanguage: "text",
  });
}
