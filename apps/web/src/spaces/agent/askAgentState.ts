import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceBlockId, SpaceCommentAnchor, SpacePageId } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "~/rpc/atomRegistry";

export interface SpaceAskAgentTarget {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  /** Absent: the whole page. */
  readonly blockId?: SpaceBlockId;
  /** The selected text the ask is about. */
  readonly quote?: string;
  /** Where a kept comment attaches; absent when the ask cannot leave one. */
  readonly comment?: { readonly blockId: SpaceBlockId; readonly anchor: SpaceCommentAnchor };
}

/** What the Ask agent dialog is about, or null while it is closed. Every entry point sets it. */
export const spaceAskAgentAtom = Atom.make<SpaceAskAgentTarget | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("space-ask-agent:dialog"),
);

export function openSpaceAskAgent(target: SpaceAskAgentTarget): void {
  appAtomRegistry.set(spaceAskAgentAtom, target);
}
