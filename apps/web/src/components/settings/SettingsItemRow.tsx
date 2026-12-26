import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { T, useGT, Var } from "gt-react";
import { MoreVertical } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useManagedPolicy } from "../../state/managedPolicy";
import { textDirection } from "../../textDirection";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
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
  /** Left out when this session can't edit the item. */
  readonly onEdit?: (() => void) | undefined;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const nameId = useId();
  const policy = useManagedPolicy(environmentId);
  const controls = (
    <div className="flex shrink-0 items-center gap-2">
      <Menu>
        <SharedTooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost-muted"
                  aria-label={gt`More actions for ${{ name }}`}
                />
              }
            />
          }
          label={gt`More actions`}
        >
          <MoreVertical />
        </SharedTooltipTrigger>
        <MenuPopup align="end">
          {onEdit ? (
            <MenuItem onClick={onEdit}>
              <T>Edit</T>
            </MenuItem>
          ) : null}
          {menuItems}
          <MenuItem variant="destructive" onClick={onRemove}>
            <T>Remove</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
      <Switch
        checked={enabled}
        onCheckedChange={onEnabledChange}
        aria-label={gt`Enable ${{ name }}`}
      />
    </div>
  );
  return (
    <div data-slot="settings-row" className="flex items-center gap-3 px-3 py-3 sm:px-4">
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4.5">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <h3
          id={nameId}
          dir={textDirection(name)}
          className="truncate text-sm font-medium text-foreground"
        >
          {name}
        </h3>
        <p className="truncate text-xs text-muted-foreground">{detail}</p>
        {problem ? <p className="text-xs text-destructive">{problem}</p> : null}
      </div>
      {readOnly ? (
        enabled ? null : (
          <span className="shrink-0 text-xs text-muted-foreground">
            <T context="a saved connection that is turned off">Off</T>
          </span>
        )
      ) : policy !== undefined && isManagedSettingPath(policy, settingPath) ? (
        <SettingsInertControl
          reason={gt`Managed by ${{ organization: policy.organization }}.`}
          labelledBy={nameId}
        >
          {controls}
        </SettingsInertControl>
      ) : (
        controls
      )}
    </div>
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
