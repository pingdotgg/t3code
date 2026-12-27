import { minuteTick } from "@t3tools/client-runtime/clock";
import { countThreadAttention } from "@t3tools/client-runtime/state/thread-status";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import * as Atom from "effect/reactivity/Atom";

import { environmentThreadShells } from "../state/threads.ts";
import { chatsVisibleAtom } from "./rootNavigation.ts";

const minuteAtom = Atom.make((get) => {
  get.addFinalizer(minuteTick.subscribe(() => get.setSelf(minuteTick.getSnapshot())));
  return minuteTick.getSnapshot();
});

export const chatsAttentionAtom = Atom.make((get) => {
  if (get(chatsVisibleAtom)) return 0;
  const delegated = get(environmentThreadShells.delegatedUnderParentAtom);
  return countThreadAttention(
    get(environmentThreadShells.quietThreadShellsAtom),
    `${get(minuteAtom)}:00.000Z`,
    (thread) =>
      !isShownUnderParent(
        { environmentId: thread.environmentId, threadId: thread.id },
        thread.lineage,
        delegated,
      ),
    (thread) => thread.lastVisitedAt ?? undefined,
  ).total;
});
