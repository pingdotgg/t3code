import type { EnvironmentId } from "@t2code/contracts";
import type { SpaceCapability, SpacePageId } from "@t2code/contracts/spaces";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "~/rpc/atomRegistry";

export interface SpaceAgentReviewTarget {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
}

/** The page whose agent changes are under review, or null while the dialog is closed. */
export const spaceAgentReviewAtom = Atom.make<SpaceAgentReviewTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("space-agent-review:dialog"),
);

export function openSpaceAgentReview(target: SpaceAgentReviewTarget): void {
  appAtomRegistry.set(spaceAgentReviewAtom, target);
}

/** Review reads version history and actors, and its restores carry the new keys. */
export function agentReviewSupported(features: NonNullable<SpaceCapability["features"]>): boolean {
  return (
    features.agentReview === true &&
    features.pageHistory === true &&
    features.revisionActors === true
  );
}
