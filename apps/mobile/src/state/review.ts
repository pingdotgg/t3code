import { createReviewEnvironmentAtoms } from "@t3tools/client-runtime/state/review";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts/review";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import { createReviewAnswers } from "./reviewAnswers";

const EMPTY_GIT_SECTIONS = Object.freeze<ReadonlyArray<ReviewDiffPreviewSource>>([]);

// The last answered preview per worktree, so review keeps showing git sections while the live
// query is not mounted. useReviewSections still hides them unless the session grants file reads.
const lastGitSections = createReviewAnswers({
  label: "mobile:review:git-sections",
  empty: EMPTY_GIT_SECTIONS,
  chars: (sources) => sources.reduce((total, source) => total + source.diff.length, 0),
});

const worktreeKey = (environmentId: EnvironmentId, cwd: string) =>
  JSON.stringify([environmentId, cwd]);

export function lastReviewGitSectionsAtom(environmentId: EnvironmentId, cwd: string) {
  return lastGitSections.answerAtom(worktreeKey(environmentId, cwd));
}

export const reviewEnvironment = createReviewEnvironmentAtoms(connectionAtomRuntime, {
  onDiffPreviewAnswer: (target, value, registry) =>
    Effect.sync(() => {
      const atom = lastReviewGitSectionsAtom(target.environmentId, target.input.cwd);
      const kind = target.input.sourceKind;
      lastGitSections.record(
        registry,
        worktreeKey(target.environmentId, target.input.cwd),
        kind === undefined
          ? value.sources
          : [
              ...registry.get(atom).filter((source) => source.kind !== kind),
              ...value.sources.filter((source) => source.kind === kind),
            ],
      );
    }),
});
