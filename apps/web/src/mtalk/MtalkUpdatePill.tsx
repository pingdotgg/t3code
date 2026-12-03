import type { MtalkUpdateCheckResult } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowDownToLineIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { toastManager } from "../components/ui/toast";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { mtalkRemoteEnvironment } from "./remoteState";

const UPDATE_POLL_INTERVAL_MS = 30 * 60 * 1000;

export function MtalkUpdatePill() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const checkUpdate = useAtomCommand(mtalkRemoteEnvironment.updateCheck, {
    reportFailure: false,
  });
  const applyUpdate = useAtomCommand(mtalkRemoteEnvironment.updateApply, {
    reportFailure: false,
  });

  const [update, setUpdate] = useState<MtalkUpdateCheckResult | null>(null);
  const [applying, setApplying] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls GitHub Releases via local server RPC on boot and every 30 minutes
  useEffect(() => {
    if (!primaryEnvironmentId) return;
    let cancelled = false;
    const runCheck = () => {
      void checkUpdate({ environmentId: primaryEnvironmentId, input: {} })
        .then((res) => {
          if (!cancelled && res._tag === "Success") {
            setUpdate(res.value);
          }
        })
        .catch(() => {});
    };
    const initialTimer = window.setTimeout(runCheck, 4000);
    const interval = window.setInterval(runCheck, UPDATE_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
    };
  }, [primaryEnvironmentId, checkUpdate]);

  if (
    !primaryEnvironmentId ||
    !update?.updateAvailable ||
    !update.latestTag ||
    !update.current.canSelfUpdate
  ) {
    return null;
  }

  const handleUpdate = async () => {
    if (applying) return;
    setApplying(true);
    try {
      const res = await applyUpdate({
        environmentId: primaryEnvironmentId,
        input: update.latestTag ? { tag: update.latestTag } : {},
      });
      if (res._tag === "Failure") {
        throw new Error(String(res.cause));
      }
      toastManager.add({
        type: "success",
        title: gt`Updating mTalk`,
        description: res.value.message,
      });
    } catch (err) {
      setApplying(false);
      toastManager.add({
        type: "error",
        title: gt`Update failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        disabled={applying}
        onClick={() => void handleUpdate()}
        tooltip={gt`Update mTalk to ${{ tag: update.latestTag }}`}
      >
        <ArrowDownToLineIcon className="size-4 text-primary" />
        <span className="truncate font-medium text-foreground">
          {applying ? <T>Updating &amp; restarting…</T> : <T>Update mTalk</T>}
        </span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
