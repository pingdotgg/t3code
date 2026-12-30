import { useAtomValue } from "@effect/atom-react";
import { environmentDraftAtom } from "@t3tools/client-runtime/environment-editing";
import {
  connectionDiagnosisText,
  type EnvironmentPresentation,
  environmentMcpUrl,
  hasRelayRoute,
  hasSavedBearerRoute,
} from "@t3tools/client-runtime/connection";
import {
  environmentIconLock,
  environmentRenameLock,
} from "@t3tools/client-runtime/environment-identity";
import {
  activeConnectionRoute,
  type EnvironmentAction,
} from "@t3tools/client-runtime/environment-page";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { Discovery } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import { IS_TEAM_RELAY_ACCOUNT } from "../../cloud/config.ts";
import { msg, type Msg } from "gt-i18n";
import { useState } from "react";

import { m, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";
import { connectionDiagnosis, connectionState } from "./environmentStatus.ts";
import { showReason } from "./ProblemRow.tsx";
import { openAccount } from "./T3ConnectProfilePage.tsx";

/** apps/mobile's useRetryEnvironment: a retry does nothing while the environment is switched off. */
export function reconnectEnvironment(environmentId: EnvironmentId): void {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  void (entry?.enabled === false
    ? runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
        environmentId,
        enabled: true,
      })
    : runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId));
}

export function setEnvironmentEnabled(environmentId: EnvironmentId, enabled: boolean): void {
  void runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, { environmentId, enabled });
}

export function setEnvironmentPinned(environmentId: EnvironmentId, pinned: boolean): void {
  void runAtomCommand(appAtomRegistry, environmentCatalog.setPinned, { environmentId, pinned });
}

const RELAY_REMOVAL_ACCOUNT_NOTE: Record<Discovery.RelayEnvironmentRegistration, string | Msg> = {
  registered: msg`It stays on your ${{ connect: "T3 Connect" }} account and keeps its host space. Deregister it under ${{ account: "T3 Account" }} → ${{ connect: "T3 Connect" }} to free it.`,
  unregistered: msg`It's no longer on your ${{ connect: "T3 Connect" }} account.`,
  unknown: msg`This doesn't change your ${{ connect: "T3 Connect" }} account. To deregister it there, use ${{ account: "T3 Account" }} → ${{ connect: "T3 Connect" }}.`,
};

/** apps/mobile's onRemoveEnvironmentPress: confirms, and resolves whether it removed. */
export async function removeEnvironment(environmentId: EnvironmentId): Promise<boolean> {
  const presentation = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  );
  if (presentation === null) return false;
  const name = presentation.entry.target.label;
  let removeIndex = 1;
  let choice: number;
  if (hasRelayRoute(presentation.entry)) {
    const registration = Discovery.relayEnvironmentRegistration(
      appAtomRegistry.get(relayEnvironmentDiscovery.stateValueAtom),
      environmentId,
    );
    // The account row of a TruSphere build signs in and out; it lists no computers to deregister.
    const withAccount = registration !== "unregistered" && !IS_TEAM_RELAY_ACCOUNT;
    removeIndex = withAccount ? 2 : 1;
    choice = await showAlert(
      m(msg("Remove from this device?")),
      [
        m(msg`Forget ${{ name }} and its cached threads on this device.`),
        ...(IS_TEAM_RELAY_ACCOUNT ? [] : [m(RELAY_REMOVAL_ACCOUNT_NOTE[registration])]),
      ].join("\n\n"),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        ...(withAccount ? [{ title: m(msg`Open ${{ account: "T3 Account" }}`) }] : []),
        { title: m(msg("Remove")), style: "destructive" },
      ],
    );
    if (withAccount && choice === 1) {
      openAccount();
      return false;
    }
  } else {
    choice = await showAlert(
      m(msg("Remove from this device?")),
      m(
        msg`Forget ${{ name }} and its cached threads on this device. Switch it off instead to keep it saved.`,
      ),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        { title: m(msg("Remove")), style: "destructive" },
      ],
    );
  }
  if (choice !== removeIndex) return false;
  const result = await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId);
  return result._tag === "Success";
}

/** Runs a row's or the page's action. Resolves false when nothing came of it. */
export async function runEnvironmentAction(
  action: EnvironmentAction,
  environmentId: EnvironmentId,
  page: {
    readonly mcpUrl?: string | null;
    readonly onRename?: () => void;
    readonly onRemoved?: () => void;
  } = {},
): Promise<boolean> {
  switch (action) {
    case "pin":
    case "unpin":
      setEnvironmentPinned(environmentId, action === "pin");
      return true;
    case "turn-on":
    case "turn-off":
      setEnvironmentEnabled(environmentId, action === "turn-on");
      return true;
    case "reconnect":
      reconnectEnvironment(environmentId);
      return true;
    case "rename":
      startRenaming(environmentId);
      page.onRename?.();
      return true;
    case "copy-mcp-url":
      if (page.mcpUrl == null) return false;
      copyText(page.mcpUrl);
      return true;
    case "copy-diagnostics": {
      const presentation = appAtomRegistry.get(
        environmentPresentations.presentationAtom(environmentId),
      );
      const diagnosis = connectionDiagnosis(
        presentation,
        connectionState(appAtomRegistry.get(environmentCatalog.stateAtom(environmentId))),
        m,
      );
      if (presentation === null || diagnosis === null) return false;
      copyText(connectionDiagnosisText(presentation.entry.target.label, diagnosis));
      return true;
    }
    case "remove": {
      const removed = await removeEnvironment(environmentId);
      if (removed) page.onRemoved?.();
      return removed;
    }
  }
}

/** Turns the name on the environment's page into a field, also before the page opens. */
export function startRenaming(environmentId: EnvironmentId): void {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const draft = environmentDraftAtom(environmentId, "name");
  if (entry !== undefined && appAtomRegistry.get(draft) === null) {
    appAtomRegistry.set(draft, entry.target.label);
  }
}

/** Resolves whether it was saved; a failure says why and offers another try. */
export async function saveEnvironmentIdentity(
  environmentId: EnvironmentId,
  patch: ServerSettingsPatch,
  title: string,
): Promise<boolean> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    await showReason(
      title,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The action could not be completed. Try again.")),
    );
  }
  return false;
}

/** What a saved environment allows, for its row and its page. */
export function useEnvironmentAccess(presentation: EnvironmentPresentation) {
  const { entry, connection, serverConfig } = presentation;
  const { environmentId } = entry.target;
  const connected = entry.enabled && connection.phase === "connected";
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const access = {
    environment: connected ? (serverConfig?.environment ?? null) : null,
    canWriteSettings,
  };
  const prepared = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const unsupported = connection.phase === "unsupported";
  return {
    connected,
    canRename: environmentRenameLock(access, m) === null,
    canChangeIcon: environmentIconLock(access, m) === null,
    route: activeConnectionRoute(
      entry,
      connected,
      Option.isSome(prepared) ? prepared.value.target : null,
    ),
    prepared,
    actions: {
      enabled: entry.enabled && !unsupported,
      pinned: entry.pinned === true,
      canSwitch: !unsupported || hasSavedBearerRoute(entry),
    },
  };
}

export function useConnectionDiagnosis(presentation: EnvironmentPresentation) {
  const messages = useMessages();
  const { environmentId } = presentation.entry.target;
  const state = connectionState(useAtomValue(environmentCatalog.stateAtom(environmentId)));
  return { state, diagnosis: connectionDiagnosis(presentation, state, messages) };
}

export function useEnvironmentMcpUrl({ entry }: EnvironmentPresentation, connected: boolean) {
  const { environmentId } = entry.target;
  const prepared = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const discovered = useAtomValue(
    relayEnvironmentDiscovery.stateValueAtom,
    ({ environments }) => environments.get(environmentId)?.environment.endpoint.httpBaseUrl,
  );
  // Discovery empties its map on every refresh, so the last address stays until a new one arrives or
  // the account no longer lists the machine, which takes its T3 Connect route away.
  const [last, setLast] = useState(discovered);
  if (discovered !== undefined && discovered !== last) setLast(discovered);
  return environmentMcpUrl({
    entry,
    relayHttpBaseUrl: discovered ?? (hasRelayRoute(entry) ? last : undefined),
    connectedTarget: connected && Option.isSome(prepared) ? prepared.value.target : null,
  });
}
