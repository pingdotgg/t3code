import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";

/** Opens a link in the system browser, and says so when it did not open. */
export function openExternalLink(url: string): void {
  void readLocalApi()
    ?.shell.openExternal(url)
    .catch((error: unknown) =>
      toastManager.add({
        type: "error",
        title: m(msg("Could not open the link")),
        description: thrownErrorMessage(error, m) ?? url,
      }),
    );
}
