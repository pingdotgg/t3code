import type { ComposerContextKind } from "@t3tools/contracts";
import {
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";

import { formatInlineContextReference } from "~/lib/composerContextReferences";
import type { Artifact } from "../sample";
import { readArtifacts } from "../store";
import { exampleArtifacts } from "./examples";
import { fromLibrary, type ThreadArtifact } from "./threadArtifacts";

/** The kind a message box writes for an artifact, beside T3 Code's "thread" or "file". */
export const ARTIFACT_CONTEXT = "artifact" as ComposerContextKind;

type Referred = Pick<Artifact, "number" | "title"> & { readonly key?: string };

const contextIdOf = (artifact: Referred) =>
  toKindScopedComposerContextId(ARTIFACT_CONTEXT, artifact.key ?? String(artifact.number));

/** The text a chip is stored as, so it is kept with the rest of an unsent message. */
export const artifactReference = (artifact: Referred) =>
  formatInlineContextReference({
    kind: ARTIFACT_CONTEXT,
    contextId: contextIdOf(artifact),
    label: sanitizeComposerContextLabel(artifact.title, ARTIFACT_CONTEXT),
  });

const example = (matches: (artifact: Referred) => boolean): ThreadArtifact | undefined => {
  const made = exampleArtifacts([]).find(matches);
  if (made) return made;
  const other = readArtifacts().find(matches);
  return other && fromLibrary(other);
};

/** The example artifact a chip stands for. */
export const referredArtifact = (contextId: string) =>
  example((artifact) => contextIdOf(artifact) === contextId);

/** The example artifact a tab was opened for. */
export const referredArtifactByKey = (key: string) =>
  example((artifact) => String(artifact.number) === key);
