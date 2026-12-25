import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceCapability, SpacePageId } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";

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
