import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostStorageAnalysis,
  HostStorageEntry,
  HostStorageManageInput,
} from "@t3tools/contracts/resourceTelemetry";
import { useGT } from "gt-react";
import { CopyIcon, EllipsisIcon, FolderInputIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { useId, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useEnvironments } from "../../state/environments";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useSettingsCommandError } from "./useSettingsCommandError";

type StorageAction = HostStorageManageInput["action"];

interface StorageTarget {
  environmentId: EnvironmentId;
  listing: HostStorageAnalysis;
  entry: HostStorageEntry;
  onChange: () => void;
}

export function StorageItemActions({
  editable,
  onCopy,
  ...target
}: StorageTarget & { editable: boolean; onCopy: () => void }) {
  const gt = useGT();
  const [action, setAction] = useState<StorageAction | null>(null);
  const { entry } = target;
  if (!editable || !entry.revision) {
    if (action !== null) setAction(null);
    return (
      <Button
        variant="ghost-muted"
        size="icon-xs"
        aria-label={gt`Copy path for ${{ name: entry.name }}`}
        onClick={onCopy}
      >
        <CopyIcon />
      </Button>
    );
  }

  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`More actions for ${{ label: entry.name }}`}
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuItem onClick={onCopy}>
            <CopyIcon />
            {gt`Copy path`}
          </MenuItem>
          <MenuItem onClick={() => setAction("rename")}>
            <PencilIcon />
            {gt`Rename`}
          </MenuItem>
          <MenuItem onClick={() => setAction("move")}>
            <FolderInputIcon />
            {gt`Move`}
          </MenuItem>
          <MenuSeparator />
          <MenuItem variant="destructive" onClick={() => setAction("trash")}>
            <Trash2Icon />
            {gt`Move to Trash`}
          </MenuItem>
        </MenuPopup>
      </Menu>
      {action && (
        <StorageItemDialog
          {...target}
          action={action}
          revision={entry.revision}
          onClose={() => setAction(null)}
        />
      )}
    </>
  );
}

function StorageItemDialog({
  environmentId,
  listing,
  entry,
  action,
  revision,
  onClose,
  onChange,
}: StorageTarget & {
  action: StorageAction;
  revision: string;
  onClose: () => void;
}) {
  const gt = useGT();
  const commandError = useSettingsCommandError("system-storage");
  const settingsScope = useOptionalSettingsScope();
  const { environments } = useEnvironments();
  const host =
    settingsScope?.environment?.label ??
    environments.find((entry) => entry.environmentId === environmentId)?.label ??
    environmentId;
  const inputId = useId();
  const [destination, setDestination] = useState(action === "rename" ? entry.name : "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const manage = useAtomCommand(serverEnvironment.manageStorage, { reportFailure: false });
  const folders =
    action === "move"
      ? listing.entries.filter((item) => item.directory && item.path !== entry.path)
      : [];
  const disabled =
    saving ||
    (action !== "trash" &&
      (!destination.trim() ||
        (action === "rename"
          ? destination === entry.name
          : destination === listing.path || destination === entry.path)));
  const submit = async () => {
    if (disabled) return;
    setSaving(true);
    setError(null);
    const response = await manage({
      environmentId,
      input: {
        mount: listing.mount,
        path: entry.path,
        revision,
        action,
        ...(action === "trash" ? {} : { destination }),
      },
    });
    setSaving(false);
    if (response._tag === "Failure") {
      if (!isAtomCommandInterrupted(response)) setError(commandError(response));
      return;
    }
    toastManager.add({
      type: "success",
      title:
        action === "trash"
          ? gt`Moved to Trash`
          : action === "rename"
            ? gt`Item renamed`
            : gt`Item moved`,
    });
    onClose();
    onChange();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup showCloseButton={false}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle data-broadcast-private>
              {action === "trash"
                ? gt`Move to Trash on ${{ host }}?`
                : action === "rename"
                  ? gt`Rename on ${{ host }}`
                  : gt`Move on ${{ host }}`}
            </DialogTitle>
            <DialogDescription>
              <span
                className="wrap-anywhere block font-mono text-xs"
                dir="ltr"
                data-broadcast-private
              >
                {entry.path}
              </span>
              {action === "trash" && (
                <span className="mt-2 block">{gt`Space is reclaimed when you empty the Trash on that machine.`}</span>
              )}
              {action === "move" && (
                <span className="mt-2 block">{gt`Use the full path of an existing folder on this disk.`}</span>
              )}
            </DialogDescription>
            {action !== "trash" && (
              <div className="flex flex-col gap-2 pt-1" data-broadcast-private>
                <Label htmlFor={inputId}>
                  {action === "rename" ? gt`New name` : gt`Destination folder`}
                </Label>
                <Input
                  id={inputId}
                  font="mono"
                  autoComplete="off"
                  spellCheck={false}
                  required
                  value={destination}
                  disabled={saving}
                  onChange={(event) => setDestination(event.currentTarget.value)}
                />
                {action === "move" && (listing.parent || folders.length > 0) && (
                  <Select
                    value={null}
                    disabled={saving}
                    onValueChange={(path: string | null) => {
                      if (path) setDestination(path);
                    }}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Choose a nearby folder`}>
                      <SelectValue placeholder={gt`Choose a nearby folder`} />
                    </SelectTrigger>
                    <SelectPopup data-broadcast-private>
                      {listing.parent && (
                        <SelectItem value={listing.parent}>{gt`Parent folder`}</SelectItem>
                      )}
                      {folders.map((item) => (
                        <SelectItem key={item.path} value={item.path}>
                          <span dir="ltr" className="block truncate">
                            {item.name}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                )}
              </div>
            )}
            {error && (
              <p role="alert" className="wrap-anywhere text-sm text-destructive-foreground">
                {error}
              </p>
            )}
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={onClose}
            >{gt`Cancel`}</Button>
            <Button
              type="submit"
              variant={action === "trash" ? "destructive" : "default"}
              disabled={disabled}
            >
              {saving && <Spinner />}
              {action === "trash" ? gt`Move to Trash` : action === "rename" ? gt`Rename` : gt`Move`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
