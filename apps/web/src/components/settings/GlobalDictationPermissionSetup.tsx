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
          Open each missing permission below. In System Settings, turn on T3 Code. If it is missing,
          drag the T3 Code icon from the guide into the list, or use the + button to add your
          running copy from Applications. If macOS asks you to quit and reopen T3, follow its
          prompt.
        </T>
      </p>
      <div className="flex flex-wrap gap-2">
        {!permissions.accessibility && (
          <Button size="sm" variant="outline" onClick={() => openPane("accessibility")}>
            <T>Open Accessibility settings</T>
          </Button>
        )}
        {!permissions.inputMonitoring && (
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
