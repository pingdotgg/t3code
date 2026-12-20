import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  ITEM_SHARING_WARNING,
  itemSyncHostCount,
  type SyncedItemAction,
  syncedItemApplied,
  syncedItemControl,
  syncedItemDisabledReason,
  syncedItemWrite,
} from "@t3tools/client-runtime/state/synced-items";
import type { EnvironmentId, SyncedItemCollection } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { T, useMessages, msg } from "gt-react";
import { GlobeIcon, PinIcon } from "lucide-react";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { SettingsInertControl } from "./settingsLayout";

export function SyncedItemShareControl({
  environmentId,
  collection,
  itemId,
  disabled = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly collection: SyncedItemCollection;
  readonly itemId: string;
  readonly disabled?: boolean;
}) {
  const m = useMessages();
  const { environments } = useEnvironments();
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const env = environments.find((candidate) => candidate.environmentId === environmentId);
  const state = syncedItemControl(
    environmentId,
    env?.connection.phase === "connected" ? env.serverConfig : null,
    itemSyncHostCount(environments),
    collection,
    itemId,
  );
  const permitted = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(
      environmentId,
      state ? { patch: state.actions[0].patch } : undefined,
    ),
  );
  if (!state) return null;
  const reason = syncedItemDisabledReason(state, permitted, m);
  const send = (action: SyncedItemAction) => {
    const write = syncedItemWrite(state, action, readEnvironmentScope);
    if (!write) {
      toastManager.add({
        type: "error",
        title: m(msg("Setting not saved")),
        description: m(msg("This connection lacks permission to change these settings.")),
      });
      return;
    }
    void persistServer(write).then((result) => {
      if (result._tag === "Success" && syncedItemApplied(state, action, result.value)) return;
      toastManager.add({
        type: "error",
        title: m(msg("Setting not saved")),
        ...(result._tag === "Failure"
          ? {
              description:
                errorDisplayMessage(Cause.squash(result.cause), m) ??
                m(msg("An unexpected error occurred.")),
            }
          : {}),
      });
    });
  };

  const controlKey = JSON.stringify([environmentId, state.key]);
  const control = !state.shared ? (
    <Popover key={controlKey}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={disabled || reason !== undefined}
              />
            }
          />
        }
        label={m(ITEM_SHARING_WARNING)}
      >
        <GlobeIcon aria-hidden className="size-3" />
        {m(state.actions[0].label)}
      </SharedTooltipTrigger>
      <PopoverPopup width="md" align="end" touchBackdrop>
        <div className="flex flex-col gap-3">
          <PopoverTitle>{m(state.actions[0].label)}</PopoverTitle>
          <p className="text-sm text-muted-foreground">{m(ITEM_SHARING_WARNING)}</p>
          <div className="flex justify-end gap-2">
            <PopoverClose render={<Button size="sm" variant="outline" />}>
              <T>Cancel</T>
            </PopoverClose>
            <PopoverClose
              render={<Button size="sm" disabled={disabled || reason !== undefined} />}
              onClick={() => send("share")}
            >
              {m(state.actions[0].label)}
            </PopoverClose>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  ) : (
    <Menu key={controlKey}>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={state.localOverride ? "outline" : "secondary"}
            disabled={disabled || reason !== undefined}
          />
        }
      >
        {state.localOverride ? (
          <>
            <PinIcon aria-hidden className="size-3" />
            <T>Kept local</T>
          </>
        ) : (
          <>
            <GlobeIcon aria-hidden className="size-3" />
            <T>Shared</T>
          </>
        )}
      </MenuTrigger>
      <MenuPopup align="end">
        {state.actions.map(({ action, label }) => (
          <MenuItem key={action} onClick={() => send(action)}>
            {m(label)}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
  return reason === undefined ? (
    control
  ) : (
    <SettingsInertControl reason={reason}>{control}</SettingsInertControl>
  );
}
