import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import { type M, getMessages, msg, T, useMessages } from "gt-react";
import { ArrowRightIcon } from "lucide-react";

import {
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateReleaseUrl,
} from "./desktopUpdate.logic";
import { toastManager } from "./ui/toast";

type DesktopUpdateShell = Pick<
  DesktopBridge,
  "openExternal" | "armQuietRelaunch" | "cancelQuietRelaunch"
>;

export async function openDesktopUpdateReleaseNotes(
  shell: DesktopUpdateShell | undefined,
  releaseUrl: string,
): Promise<void> {
  try {
    if (shell && (await shell.openExternal(releaseUrl))) return;
  } catch {}
  toastManager.add({
    type: "error",
    title: (await getMessages())(msg("Unable to open release notes")),
  });
}

function ReleaseNotesLink({
  shell,
  releaseUrl,
}: {
  shell: DesktopUpdateShell;
  releaseUrl: string;
}) {
  return (
    <button
      className="ml-2 inline cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-4 transition-colors hover:text-foreground"
      onClick={() => {
        void openDesktopUpdateReleaseNotes(shell, releaseUrl);
      }}
      type="button"
    >
      <T>Read more</T>
      <ArrowRightIcon
        aria-hidden
        className="ml-1 inline size-3 -rotate-45 align-[-0.125em]"
        strokeWidth={2.25}
      />
    </button>
  );
}

function ArmQuietRelaunchButton({ shell }: { shell: DesktopUpdateShell }) {
  const m = useMessages();
  if (!shell.armQuietRelaunch) return null;
  return (
    <button
      className="ml-2 inline cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-4 transition-colors hover:text-foreground"
      onClick={() => {
        void shell.armQuietRelaunch?.().then((state) => {
          if (state.quietRelaunch?.armed !== true) return;
          const cancelQuietRelaunch = shell.cancelQuietRelaunch;
          const id = toastManager.add({
            type: "info",
            title: m(msg("Relaunch scheduled")),
            description: m(msg("T3 Code will relaunch quietly once hidden and idle.")),
            ...(cancelQuietRelaunch
              ? {
                  actionProps: {
                    children: m(msg("Cancel")),
                    onClick: () => {
                      toastManager.close(id);
                      void cancelQuietRelaunch();
                    },
                  },
                }
              : {}),
          });
        });
      }}
      type="button"
    >
      <T>Relaunch when idle</T>
    </button>
  );
}

export function showDesktopUpdateDownloadedToast(
  shell: DesktopUpdateShell,
  state: DesktopUpdateState,
  m: M,
): void {
  const releaseUrl = getDesktopUpdateReleaseUrl(getDesktopUpdateDownloadedVersion(state));
  const showArmAction =
    Boolean(shell.armQuietRelaunch) &&
    state.quietRelaunch?.supported !== false &&
    !state.quietRelaunch?.armed;
  toastManager.add({
    type: "success",
    title: m(msg("Update downloaded")),
    description: (
      <>
        <T>Restart the app from the update button to install it.</T>
        {showArmAction ? <ArmQuietRelaunchButton shell={shell} /> : null}
        {releaseUrl ? <ReleaseNotesLink releaseUrl={releaseUrl} shell={shell} /> : null}
      </>
    ),
  });
}
