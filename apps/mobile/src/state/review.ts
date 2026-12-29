import { createReviewEnvironmentAtoms } from "@t3tools/client-runtime/state/review";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts/review";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";

const EMPTY_GIT_SECTIONS = Object.freeze<ReadonlyArray<ReviewDiffPreviewSource>>([]);

// The last answered preview per worktree, so review keeps showing git sections while the live
// query is not mounted. useReviewSections still hides them unless the session grants file reads.
const lastGitSectionsFamily = Atom.family((key: string) =>
  Atom.make(EMPTY_GIT_SECTIONS).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:review:git-sections:${key}`),
  ),
);

export function lastReviewGitSectionsAtom(
  environmentId: EnvironmentId,
  cwd: string,
  ignoreWhitespace: boolean,
) {
  return lastGitSectionsFamily(JSON.stringify([environmentId, cwd, ignoreWhitespace]));
}

export const reviewEnvironment = createReviewEnvironmentAtoms(connectionAtomRuntime, {
  onDiffPreviewAnswer: (target, value, registry) =>
    Effect.sync(() => {
      // Single-commit previews omit sourceKind; never let them overwrite the working-tree/branch cache.
      if (target.input.commitSha !== undefined) return;
      const atom = lastReviewGitSectionsAtom(
        target.environmentId,
        target.input.cwd,
        target.input.ignoreWhitespace === true,
      );
      const kind = target.input.sourceKind;
      registry.set(
        atom,
        kind === undefined
          ? value.sources
          : [
              ...registry.get(atom).filter((source) => source.kind !== kind),
              ...value.sources.filter((source) => source.kind === kind),
            ],
      );
    }),
});
