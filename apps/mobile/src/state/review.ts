import {
  createReviewCheckoutAtom,
  createReviewEnvironmentAtoms,
} from "@t3tools/client-runtime/state/review";
import type { EnvironmentId, ReviewDiffPreviewSource } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { filesystemEnvironment } from "./filesystem";
import { environmentThreadDetails } from "./threads";
import { vcsEnvironment } from "./vcs";

export const reviewCheckoutAtom = createReviewCheckoutAtom(
  filesystemEnvironment,
  vcsEnvironment,
  environmentThreadDetails.quietThreadAtom,
);

const EMPTY_GIT_SECTIONS = Object.freeze<ReadonlyArray<ReviewDiffPreviewSource>>([]);

// The last answered preview per worktree, so review keeps showing git sections while the live
// query is not mounted. useReviewSections still hides them unless the session grants file reads.
const lastGitSectionsFamily = Atom.family((key: string) =>
  Atom.make(EMPTY_GIT_SECTIONS).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile:review:git-sections:${key}`),
  ),
);

export function lastReviewGitSectionsAtom(environmentId: EnvironmentId, cwd: string) {
  return lastGitSectionsFamily(JSON.stringify([environmentId, cwd]));
}

export const reviewEnvironment = createReviewEnvironmentAtoms(connectionAtomRuntime, {
  onDiffPreviewAnswer: (target, value, registry) =>
    Effect.sync(() => {
      const atom = lastReviewGitSectionsAtom(target.environmentId, target.input.cwd);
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
