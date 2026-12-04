import type { MtalkUpdateCheckResult } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ArrowDownToLineIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { usePrimaryEnvironmentId } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { mtalkRemoteEnvironment } from "./remoteState";

export function MtalkAppUpdateSection() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const checkUpdate = useAtomCommand(mtalkRemoteEnvironment.updateCheck, {
    reportFailure: false,
  });
  const applyUpdate = useAtomCommand(mtalkRemoteEnvironment.updateApply, {
    reportFailure: false,
  });

  const [updateCheck, setUpdateCheck] = useState<MtalkUpdateCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads current app build info and checks latest GitHub Release on mount
  useEffect(() => {
    if (!primaryEnvironmentId) return;
    let cancelled = false;
    void checkUpdate({ environmentId: primaryEnvironmentId, input: {} })
      .then((res) => {
        if (!cancelled && res._tag === "Success") {
          setUpdateCheck(res.value);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [primaryEnvironmentId, checkUpdate]);

  if (!primaryEnvironmentId) return null;

  const handleCheck = async () => {
    setChecking(true);
    try {
      const res = await checkUpdate({ environmentId: primaryEnvironmentId, input: {} });
      if (res._tag === "Success") {
        setUpdateCheck(res.value);
        toastManager.add({
          type: "success",
          title: res.value.updateAvailable
            ? gt`Update available (${{ tag: res.value.latestTag ?? "" }})`
            : gt`mTalk is up to date`,
        });
      } else {
        throw new Error(String(res.cause));
      }
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Could not check for updates`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setChecking(false);
    }
  };

  const handleApply = async () => {
    setUpdating(true);
    try {
      const res = await applyUpdate({
        environmentId: primaryEnvironmentId,
        input: updateCheck?.latestTag ? { tag: updateCheck.latestTag } : {},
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
      setUpdating(false);
      toastManager.add({
        type: "error",
        title: gt`Update failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-1">
      <div className="space-y-0.5">
        <p className="text-sm font-medium text-foreground">
          <T>Desktop App</T>
        </p>
        <p className="text-xs text-muted-foreground">
          {updateCheck?.current.releaseTag ? (
            <>
              <T>
                Running{" "}
                <span className="font-mono text-foreground">
                  <Var>{updateCheck.current.releaseTag}</Var>
                </span>
              </T>
              {updateCheck.current.commit ? (
                <span className="font-mono"> ({updateCheck.current.commit})</span>
              ) : null}
            </>
          ) : (
            <T>Running local build</T>
          )}
          {updateCheck?.latestTag && !updateCheck.updateAvailable ? (
            <>
              {" · "}
              <span className="text-success">
                <T>Up to date</T>
              </span>
            </>
          ) : null}
        </p>
      </div>

      <div className="flex items-center gap-2">
        {updateCheck?.updateAvailable && updateCheck.latestTag ? (
          updateCheck.current.canSelfUpdate ? (
            <Button size="xs" disabled={updating} onClick={() => void handleApply()}>
              <ArrowDownToLineIcon className="size-3.5" />
              {updating ? (
                <T>Downloading &amp; restarting…</T>
              ) : (
                <T>
                  Update to <Var>{updateCheck.latestTag}</Var>
                </T>
              )}
            </Button>
          ) : updateCheck.releaseUrl ? (
            <a
              href={updateCheck.releaseUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
            >
              <T>
                Release <Var>{updateCheck.latestTag}</Var>
              </T>
              <ExternalLinkIcon className="size-3" />
            </a>
          ) : null
        ) : null}

        <Button variant="outline" size="xs" disabled={checking} onClick={() => void handleCheck()}>
          <RefreshCwIcon className={`size-3.5 ${checking ? "animate-spin" : ""}`} />
          <T>Check for updates</T>
        </Button>
      </div>
    </div>
  );
}
