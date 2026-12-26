import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { T, useGT, Var } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useManagedPolicy } from "../../state/managedPolicy";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { MenuItem, MenuSeparator } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsItem } from "./SettingsItem";
import { SettingsInertControl } from "./settingsLayout";

/** Resolves to whether the settings were saved. A failure has already been shown. */
export function useSaveEnvironmentSettings(environmentId: EnvironmentId) {
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  return (patch: Parameters<typeof updateSettings>[0]) =>
    new Promise<boolean>((resolve) =>
      updateSettings(patch, { onSaved: () => resolve(true), onFailed: () => resolve(false) }),
    );
}

/** One connection an environment has saved: what it is, whether it is on, editing and removing it. */
export function SettingsItemRow({
  environmentId,
  settingPath,
  icon,
  name,
  detail,
  problem,
  enabled,
  readOnly,
  menuItems,
  onEnabledChange,
  onEdit,
  onRemove,
}: {
  readonly environmentId: EnvironmentId;
  /** Dot path of the item, which an administrator can lock. */
  readonly settingPath: string;
  readonly icon: ReactNode;
  readonly name: string;
  readonly detail: ReactNode;
  readonly problem?: string | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  readonly menuItems?: ReactNode;
  readonly onEnabledChange: (enabled: boolean) => void;
  /** Left out when this connection can remove the item or turn it off, but not change it. */
  readonly onEdit: (() => void) | undefined;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const nameId = useId();
  const policy = useManagedPolicy(environmentId);
  const managedReason =
    !readOnly && policy !== undefined && isManagedSettingPath(policy, settingPath)
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : undefined;
  const toggle = (
    <Switch
      checked={enabled}
      disabled={readOnly}
      onCheckedChange={onEnabledChange}
      aria-label={gt`Enable ${{ name }}`}
    />
  );
  return (
    <SettingsItem
      icon={icon}
      name={name}
      nameId={nameId}
      detail={detail}
      problem={problem}
      muted={!enabled}
      menu={
        readOnly || managedReason !== undefined ? undefined : (
          <>
            {onEdit ? (
              <MenuItem onClick={onEdit}>
                <T>Edit</T>
              </MenuItem>
            ) : null}
            {menuItems}
            {onEdit || menuItems ? <MenuSeparator /> : null}
            <MenuItem variant="destructive" onClick={onRemove}>
              <T>Remove</T>
            </MenuItem>
          </>
        )
      }
      actions={
        managedReason === undefined ? (
          toggle
        ) : (
          <SettingsInertControl reason={managedReason} labelledBy={nameId}>
            {toggle}
          </SettingsInertControl>
        )
      }
    />
  );
}

/** Asks before removing a saved item, and stays open until it is gone. */
export function RemoveSettingsItemDialog({
  name,
  description,
  onRemove,
  onClose,
}: {
  readonly name: string;
  readonly description: ReactNode;
  readonly onRemove: () => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [removing, setRemoving] = useState(false);
  const remove = async () => {
    setRemoving(true);
    const removed = await onRemove();
    setRemoving(false);
    if (!removed) return;
    onClose();
    toastManager.add({ type: "success", title: gt`Removed ${{ name }}` });
  };
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>
              Remove <Var>{name}</Var>?
            </T>
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="ghost" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            variant="destructive"
            aria-busy={removing}
            disabled={removing}
            onClick={() => void remove()}
          >
            {removing ? <Spinner /> : null}
            {removing ? gt`Removing` : gt`Remove`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** What is wrong with the field above it. */
export function FieldProblem({ children }: { readonly children: string | null }) {
  return children === null ? null : (
    <p role="alert" className="text-xs text-destructive">
      {children}
    </p>
  );
}
