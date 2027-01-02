import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { releaseChannelOf } from "@t3tools/shared/releaseResource";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { RELEASE_CHANNEL } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useRunningAppVersion } from "../../state/desktopUpdate";
import { getDesktopUpdateReleaseUrl } from "../desktopUpdate.logic";
import { Button, InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AboutVersionTitle() {
  const gt = useGT();
  const messages = useMessages();
  const version = useRunningAppVersion();
  // Dev and unversioned builds have no release, and preview releases stay drafts that 404 for users.
  const releaseUrl =
    RELEASE_CHANNEL === "dev" ||
    RELEASE_CHANNEL === "preview" ||
    releaseChannelOf(version) === "preview" ||
    version === "0.0.0"
      ? null
      : getDesktopUpdateReleaseUrl(version);
  const [copiedVersion, setCopiedVersion] = useState<string | null>(null);
  const { copyToClipboard, isCopied: hasCopied } = useCopyToClipboard<string>({
    target: {
      target: "version",
      unavailableMessage: msg("Clipboard API is unavailable while copying version."),
      failureMessage: msg("Failed to copy version to the clipboard."),
    },
    onCopy: setCopiedVersion,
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

  const isCopied = hasCopied && copiedVersion === version;

  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <span>
        <T>Version</T>
      </span>
      <code className="inline-flex items-center gap-2 text-2xs font-medium">
        {releaseUrl ? (
          <>
            <SharedTooltipTrigger
              render={
                <InlineButton
                  tone="muted"
                  aria-label={`${version}, ${gt`View release on GitHub`}`}
                  render={<a href={releaseUrl} target="_blank" rel="noreferrer noopener" />}
                >
                  {version}
                </InlineButton>
              }
              label={gt`View release on GitHub`}
            />
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  className="-mt-1 pointer-coarse:after:-start-1.5"
                  aria-label={isCopied ? gt`Copied` : gt`Copy version ${{ version }}`}
                  onClick={() => copyToClipboard(version, version)}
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
                aria-label={gt`Copy version ${{ version }}`}
                onClick={() => copyToClipboard(version, version)}
              >
                {version}
              </InlineButton>
            }
            label={gt`Copy version`}
          />
        )}
      </code>
    </span>
  );
}
