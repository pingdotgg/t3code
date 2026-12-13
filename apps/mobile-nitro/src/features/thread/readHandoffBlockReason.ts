import { handoffWorkState } from "@t3tools/client-runtime/handoff-request";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { threadHandoffEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadOutboxAtom } from "../../state/threadOutbox.ts";
import { environmentThreadShells } from "../../state/threads.ts";

/** Linking or cloning can outlive the render that enabled Move. */
export function readHandoffBlockReason(ref: ScopedThreadRef, manual: boolean) {
  if (
    appAtomRegistry
      .get(threadOutboxAtom)
      .some((entry) => entry.environmentId === ref.environmentId && entry.threadId === ref.threadId)
  ) {
    return m(msg("A message is still waiting to send from this device. Send or discard it first."));
  }
  return handoffWorkState(
    appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)),
    appAtomRegistry.get(threadHandoffEnvironment.canDeferAtom(ref.environmentId)),
    manual,
    m,
  ).blockedReason;
}
