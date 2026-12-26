import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";

import { T3Wordmark } from "../T3Wordmark";
import { APP_VERSION } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AboutVersionTitle() {
  const gt = useGT();
  const messages = useMessages();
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
    <span className="inline-flex items-center gap-4 py-1">
      <span
        aria-hidden
        className="grid size-14 shrink-0 place-items-center rounded-xl bg-foreground text-background shadow-xs"
      >
        <T3Wordmark className="w-8" />
      </span>
      <span className="flex flex-col gap-0.5">
        <span className="text-lg font-semibold tracking-tight">T3 Code</span>
        <span className="inline-flex items-baseline gap-2 text-xs text-muted-foreground">
          <span>
            <T>Version</T>
          </span>
          <code className="text-xs">
            <SharedTooltipTrigger
              render={
                <InlineButton
                  tone="muted"
                  aria-label={gt`Copy version ${{ version: APP_VERSION }}`}
                  onClick={() => copyToClipboard(APP_VERSION, undefined)}
                >
                  {APP_VERSION}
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
      </span>
    </span>
  );
}
