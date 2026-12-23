import type { DesktopClientStorageSettings } from "@t3tools/contracts/ipc";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { getPrivateClientStatus } from "../../privateClientState";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ClientStorageSetting() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [storage] = useState<DesktopClientStorageSettings | null>(
    () => window.desktopBridge?.getClientStorage?.() ?? null,
  );
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setStorage = window.desktopBridge?.setClientStorage;
  if (storage === null || setStorage === undefined) return null;
  const memoryOnly = storage.mode === "memory";

  const apply = async () => {
    if (memoryOnly && getPrivateClientStatus().dirty) {
      setError(
        gt`Drafts are not saved yet. Keep this window open until the server saves them, then retry.`,
      );
      return;
    }
    setUpdating(true);
    setError(null);
    try {
      await setStorage(memoryOnly ? "persistent" : "memory");
    } catch {
      setError(gt`Could not change client storage. Your current mode remains active.`);
      setUpdating(false);
    }
  };

  return (
    <>
      <SettingsRow
        devicePreference
        {...searchableSetting("memory-only-client-storage")}
        description={
          storage.managed
            ? gt`Client storage is managed by this app's configuration.`
            : gt`Keep chat caches and connection credentials in memory. Drafts save on your connected server. Requires restart and reconnecting.`
        }
        control={
          <Switch
            checked={memoryOnly}
            disabled={storage.managed || updating}
            aria-label={gt`Memory-only client storage`}
            onCheckedChange={() => setConfirmOpen(true)}
          />
        }
      />
      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!updating) {
            setConfirmOpen(open);
            if (!open) setError(null);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {memoryOnly
                ? gt`Store client data on this computer?`
                : gt`Use memory-only client storage?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {memoryOnly
                ? gt`T3 Code will restart and save client data in this user account. Your previous local environment setting will apply again.`
                : gt`T3 Code will restart in client-only mode. Reconnect to your trusted server after restart. New chat caches and connection credentials stay in memory, and drafts save on the server. Existing local data is kept.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error ? <p className="px-6 pb-4 text-sm text-destructive">{error}</p> : null}
          <AlertDialogFooter>
            <AlertDialogClose disabled={updating} render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button disabled={updating} onClick={() => void apply()}>
              {updating ? gt`Restarting…` : gt`Restart and apply`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}
