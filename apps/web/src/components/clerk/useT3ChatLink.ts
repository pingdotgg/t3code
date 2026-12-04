import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";
import { useState } from "react";

import { startT3ChatLink, unlinkT3Chat, useT3ChatAccount } from "../../cloud/t3Chat";
import { m } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import { toastManager } from "../ui/toast";

function reportFailure(title: string, cause: unknown) {
  toastManager.add({
    type: "error",
    title,
    description: thrownErrorMessage(cause, m) || m(msg("Try again.")),
  });
}

/** Starts and removes the T3 Chat link that raises the T3 Connect tunnel cap. */
export function useT3ChatLink() {
  const linkState = useT3ChatAccount();
  const [pending, setPending] = useState<"link" | "unlink" | null>(null);
  // Kept so a blocked popup still leaves the user a link to open.
  const [linkUrl, setLinkUrl] = useState<string | null>(null);

  const link = async () => {
    if (!linkState.accountId || pending) return;
    setPending("link");
    try {
      const url = await startT3ChatLink();
      setLinkUrl(url);
      await readLocalApi()
        ?.shell.openExternal(url)
        .catch(() => undefined);
    } catch (cause) {
      reportFailure(m(msg("Could not start linking")), cause);
    }
    setPending(null);
  };

  const unlink = async () => {
    if (!linkState.accountId || pending) return;
    setPending("unlink");
    try {
      await unlinkT3Chat();
      setLinkUrl(null);
      linkState.refresh();
    } catch (cause) {
      reportFailure(m(msg("Could not unlink T3 Chat")), cause);
    }
    setPending(null);
  };

  return { linkState, pending, linkUrl, link, unlink };
}
