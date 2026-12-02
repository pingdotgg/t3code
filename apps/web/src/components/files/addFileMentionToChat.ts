import { msg } from "gt-react";

import type { ComposerHandleRef } from "~/composerHandleContext";
import { m } from "~/i18n/messages";
import { toastManager } from "~/components/ui/toast";

export function addFileMentionToChat(
  composer: ComposerHandleRef["current"] | undefined,
  mention: string,
) {
  if (!composer) {
    toastManager.add({
      type: "error",
      title: m(msg("Unable to add to chat")),
      description: m(msg("Open a chat for this project and try again.")),
    });
    return;
  }
  if (!composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true })) {
    toastManager.add({
      type: "error",
      title: m(msg("Unable to add to chat")),
      description: m(msg("The chat isn't ready to accept input right now.")),
    });
  }
}
