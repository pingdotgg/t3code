import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { APP_VERSION, RELEASE_CHANNEL } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { getDesktopUpdateReleaseUrl } from "../desktopUpdate.logic";
import { Button, InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

// Dev and unversioned builds have no release, and preview releases stay drafts that 404 for users.
const RELEASE_URL =
  RELEASE_CHANNEL === "dev" || RELEASE_CHANNEL === "preview" || APP_VERSION === "0.0.0"
    ? null
    : getDesktopUpdateReleaseUrl(APP_VERSION);

export function AboutVersionTitle() {
  const gt = useGT();
  const messages = useMessages();
  const { copyToClipboard, isCopied } = useCopyToClipboard<void>({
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
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <span>
        <T>Version</T>
      </span>
      <code className="inline-flex items-center gap-2 text-2xs font-medium">
        {RELEASE_URL ? (
          <>
            <SharedTooltipTrigger
              render={
                <InlineButton
                  tone="muted"
                  aria-label={`${APP_VERSION}, ${gt`View release on GitHub`}`}
                  render={<a href={RELEASE_URL} target="_blank" rel="noreferrer noopener" />}
                >
                  {APP_VERSION}
                </InlineButton>
              }
              label={gt`View release on GitHub`}
            />
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  className="-mt-1 pointer-coarse:after:translate-x-1"
                  aria-label={isCopied ? gt`Copied` : gt`Copy version ${{ version: APP_VERSION }}`}
                  onClick={() => copyToClipboard(APP_VERSION, undefined)}
                />
              }
              label={isCopied ? gt`Copied` : gt`Copy version`}
            >
              {isCopied ? (
                <CheckIcon className="size-3 text-success" />
              ) : (
                <CopyIcon className="size-3" />
              )}
            </SharedTooltipTrigger>
          </>
        ) : (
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
            label={gt`Copy version`}
          />
        )}
      </code>
    </span>
  );
}
