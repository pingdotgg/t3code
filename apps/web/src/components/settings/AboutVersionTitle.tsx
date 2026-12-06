import { useAtomValue } from "@effect/atom-react";
import { primaryServerConfigAtom } from "../../state/server";
import { msg, T, useGT } from "gt-react";

import { APP_VERSION } from "../../branding";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { InlineButton } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AboutVersionTitle() {
  const gt = useGT();
  const build = useAtomValue(primaryServerConfigAtom)?.mtalkBuild;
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
          description: error.message,
        }),
      );
    },
  });

  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2 gap-y-1">
      <span>
        <T>Version</T>
      </span>
      <code className="text-2xs font-medium">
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
      {build ? (
        <span className="text-xs text-muted-foreground">
          <code>{build.commit?.slice(0, 12) ?? "dev"}</code>
          {build.builtAt ? ` · ${new Date(build.builtAt).toLocaleString()}` : ""}
        </span>
      ) : null}
    </span>
  );
}
