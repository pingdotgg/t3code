import { useEffect, useState } from "react";
import { T, useGT } from "gt-react";
import {
  retryGlobalDictationPermissions,
  useGlobalDictationPermissions,
} from "../../speech/globalDictationPermissions";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

export function GlobalDictationPermissionSetup() {
  const gt = useGT();
  const permissions = useGlobalDictationPermissions();
  const [bundleName, setBundleName] = useState<string | null>(null);
  const needsSetup = !!permissions && !(permissions.accessibility && permissions.inputMonitoring);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the native app bundle identity while the permission guide is visible
  useEffect(() => {
    if (!needsSetup) return;
    let active = true;
    void window.desktopBridge
      ?.getRunningAppBundleName?.()
      .then((name) => {
        if (active) setBundleName(name);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [needsSetup]);
  if (!permissions || (permissions.accessibility && permissions.inputMonitoring)) return null;

  const openPane = (permission: "accessibility" | "inputMonitoring") => {
    void window.desktopBridge
      ?.openGlobalDictationPermission?.(permission)
      .catch((error: unknown) => {
        toastManager.add({
          type: "error",
          title: gt`Could not open System Settings`,
          description: error instanceof Error ? error.message : String(error),
        });
      });
  };
  return (
    <div className="mt-3 space-y-2 rounded-md border p-3">
      <p className="text-sm font-medium">
        <T>Allow access to finish setup</T>
      </p>
      <p className="text-sm text-muted-foreground">
        <T>
          Open each missing permission and drag the app from the guide into the list in System
          Settings. Turn it on, then choose Check again. If macOS asks you to quit and reopen the
          app, follow its prompt.
        </T>
      </p>
      {bundleName && <p className="text-sm">{gt`Running app: ${bundleName}`}</p>}
      {!permissions.accessibility && (
        <p className="text-sm text-muted-foreground">
          <T>
            If Accessibility already shows an enabled app with the same name, it may be a copy with
            a different signature. Click the app in the guide to reveal this copy in Finder, drag it
            into the Accessibility list, then turn it on and choose Check again.
          </T>
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {!permissions.accessibility && (
          <Button size="sm" variant="outline" onClick={() => openPane("accessibility")}>
            <T>Open Accessibility settings</T>
          </Button>
        )}
        {permissions.accessibility && !permissions.inputMonitoring && (
          <Button size="sm" variant="outline" onClick={() => openPane("inputMonitoring")}>
            <T>Open Input Monitoring settings</T>
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={retryGlobalDictationPermissions}>
          <T>Check again</T>
        </Button>
      </div>
    </div>
  );
}
