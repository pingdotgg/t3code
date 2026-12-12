import { handoffWorkState } from "@t3tools/client-runtime/handoff-request";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadHandoffEnvironment } from "../../state/threadHandoff";
import { environmentThreadShells } from "../../state/threads";
import { threadHasQueuedMessages } from "../../state/use-thread-outbox";

/** Linking or cloning can outlive the render that enabled Move. */
export function readHandoffBlockReason(ref: ScopedThreadRef, manual: boolean) {
  if (threadHasQueuedMessages(scopedThreadKey(ref.environmentId, ref.threadId))) {
    return m(msg("A message is still waiting to send from this device. Send or discard it first."));
  }
  return handoffWorkState(
    appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)),
    appAtomRegistry.get(threadHandoffEnvironment.canDeferAtom(ref.environmentId)),
    manual,
    m,
  ).blockedReason;
}
