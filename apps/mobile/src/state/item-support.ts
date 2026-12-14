import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EMPTY_ITEM_SUPPORT,
  resolveItemSupport,
  itemSupportEqual,
  type ItemSupport,
} from "@t3tools/client-runtime/state/item-support";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentThreadDetails } from "./threads";

interface ItemSupportTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}

function supportKey(target: ItemSupportTarget): string {
  return JSON.stringify(target);
}

function parseSupportKey(key: string): ItemSupportTarget {
  return JSON.parse(key) as ItemSupportTarget;
}

const itemSupportAtomFamily = Atom.family((key: string) => {
  const target = parseSupportKey(key);
  const ref = scopeThreadRef(target.environmentId, target.threadId);
  let previous = EMPTY_ITEM_SUPPORT;
  return Atom.make((get): ItemSupport => {
    const scoped = get(environmentThreadDetails.quietThreadAtom(ref));
    if (scoped === null) return EMPTY_ITEM_SUPPORT;
    const next = resolveItemSupport(scoped.projection, target.itemId);
    if (itemSupportEqual(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`mobile-item-support:${key}`));
});

export function useItemSupport(target: {
  readonly environmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
}): ItemSupport {
  return useAtomValue(
    itemSupportAtomFamily(
      supportKey({
        environmentId: target.environmentId,
        threadId: target.sourceThreadId,
        itemId: target.sourceItemId,
      }),
    ),
  );
}
