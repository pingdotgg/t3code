import {
  type EnvironmentId,
  requiredScopesForServerSettingsPatch,
  type ServerSettingsPatch,
  type SyncedItemCollection,
  syncedItemEntryKey,
} from "@t3tools/contracts";
import { getSyncedItemState } from "@t3tools/shared/settingsSync";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages, msg } from "gt-react";
import { GlobeIcon, PinIcon } from "lucide-react";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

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
  const gt = useGT();
  const m = useMessages();
  const { environments } = useEnvironments();
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const env = environments.find((candidate) => candidate.environmentId === environmentId);
  const config = env?.serverConfig;
  if (
    !config ||
    config.environment.capabilities.settingsSync !== true ||
    !config.settings.syncSettingsEnabled
  ) {
    return null;
  }

  const state = getSyncedItemState(config.settings, environmentId, collection, itemId);
  if (environments.length <= 1 && !state.shared) return null;
  const itemExists =
    collection === "defaultProjectScripts"
      ? config.settings.defaultProjectScripts.some((script) => script.id === itemId)
      : Object.hasOwn(config.settings[collection], itemId);
  if (!state.shared && !itemExists) return null;

  const itemKey = syncedItemEntryKey(collection, itemId);
  const sendPatch = (patch: ServerSettingsPatch) => {
    const missing = requiredScopesForServerSettingsPatch(patch).find(
      (scope) => !readEnvironmentScope(environmentId, scope),
    );
    if (missing !== undefined) {
      toastManager.add({
        type: "error",
        title: m(msg("Setting not saved")),
        description: m(msg("This connection lacks permission to change these settings.")),
      });
      return;
    }
    void persistServer({ environmentId, input: { patch } }).then((result) => {
      if (result._tag === "Success") return;
      const failure = Cause.squash(result.cause);
      toastManager.add({
        type: "error",
        title: m(msg("Setting not saved")),
        description: failure instanceof Error ? failure.message : String(failure),
      });
    });
  };

  if (!state.shared) {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={disabled}
            onClick={() => sendPatch({ settingsSyncSharedItems: { [itemKey]: true } })}
          />
        }
        label={gt`Templates can include commands, arguments, and URL paths. Remove any secrets from them before sharing. Credential fields and on/off settings stay local.`}
      >
        <GlobeIcon aria-hidden className="size-3" />
        <T>Share</T>
      </SharedTooltipTrigger>
    );
  }

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant={state.localOverride ? "outline" : "secondary"}
            disabled={disabled}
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
        {state.localOverride ? (
          <MenuItem onClick={() => sendPatch({ settingsSyncLocalOverrides: { [itemKey]: false } })}>
            <T>Use shared version</T>
          </MenuItem>
        ) : (
          <MenuItem onClick={() => sendPatch({ settingsSyncLocalOverrides: { [itemKey]: true } })}>
            <T>Keep different on this machine</T>
          </MenuItem>
        )}
        <MenuItem onClick={() => sendPatch({ settingsSyncSharedItems: { [itemKey]: false } })}>
          <T>Stop sharing across environments</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}
