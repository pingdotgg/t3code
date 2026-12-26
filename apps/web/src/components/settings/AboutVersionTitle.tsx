import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useRunningAppVersion } from "../../state/desktopUpdate";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AboutVersionTitle() {
  const gt = useGT();
  const messages = useMessages();
  const version = useRunningAppVersion();
  const { copyToClipboard } = useCopyToClipboard<void>({
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy version`,
          description: thrownErrorMessage(error, messages),
        }),
      );
    },
  });

  return (
    <span className="inline-flex items-baseline gap-2">
      <span>
        <T>Version</T>
      </span>
      <code className="text-2xs font-medium">
        <SharedTooltipTrigger
          render={
            <InlineButton
              tone="muted"
              aria-label={gt`Copy version ${{ version }}`}
              onClick={() => copyToClipboard(version, undefined)}
            >
              {version}
            </InlineButton>
          }
          label={
            <>
              <T>Copy version</T>
            </>
          }
        />
      </code>
    </span>
  );
}
