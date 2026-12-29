import { useAtomValue } from "@effect/atom-react";
import {
  environmentMcpUrl,
  hasRelayRoute,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  ENVIRONMENT_MACHINE_KIND_LABELS,
  environmentIconLock,
  environmentNameToSave,
  environmentRenameLock,
} from "@t3tools/client-runtime/environment-identity";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  ENVIRONMENT_MACHINE_KINDS,
  isEnvironmentMachineKind,
} from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { relayEnvironmentDiscovery } from "../../state/cloud.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { prompt } from "../../ui/uikit.ts";
import { ValueRow } from "./controls.tsx";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { showReason } from "./ProblemRow.tsx";

/** The environment's name and icon, which its server keeps for every device, and its MCP address. */
export function EnvironmentIdentitySection({
  presentation,
}: {
  readonly presentation: EnvironmentPresentation;
}) {
  const m = useMessages();
  const { entry, serverConfig } = presentation;
  const { environmentId, label } = entry.target;
  const connected = entry.enabled && presentation.connection.phase === "connected";
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const access = {
    environment: connected ? (serverConfig?.environment ?? null) : null,
    canWriteSettings,
  };
  const renameLock = environmentRenameLock(access, m);
  const iconLock = environmentIconLock(access, m);
  // While disconnected, the page itself says to connect.
  const lock = connected ? (renameLock ?? iconLock) : null;
  const detected = serverConfig?.environment.platform.machine ?? "server";
  const icon = resolveEnvironmentMachineKind(serverConfig);
  const [copied, setCopied] = useState<string | null>(null);
  const mcpUrl = useEnvironmentMcpUrl(presentation, connected);

  const save = async (patch: ServerSettingsPatch, title: string, retry?: () => void) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false },
    );
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    await showReason(
      title,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The action could not be completed. Try again.")),
      retry,
    );
  };
  const rename = async (typed: string) => {
    const value = await prompt({
      title: m(msg("Rename environment")),
      placeholder: m(msg("Machine name")),
      initialValue: typed,
      confirmText: m(msg("Save")),
    });
    const name = value === undefined ? null : environmentNameToSave(value, label);
    if (value === undefined || name === null) return;
    await save(
      { environmentName: name },
      m(msg`Could not rename ${{ environment: label }}`),
      () => void rename(value),
    );
  };

  return (
    <GroupedSection {...(lock === null ? {} : { footer: lock })}>
      <ValueRow
        label={m(msg("Name"))}
        value={label}
        chevron="right"
        disabled={renameLock !== null}
        onPress={() => void rename(label)}
      />
      <ValueRow
        label={m(msg("Icon"))}
        value={m(ENVIRONMENT_MACHINE_KIND_LABELS[icon])}
        chevron="menu"
        disabled={iconLock !== null}
        menu={
          <MenuOverlay
            accessibilityTitle={m(msg("Icon"))}
            items={ENVIRONMENT_MACHINE_KINDS.map((kind) => ({
              id: kind,
              title: m(ENVIRONMENT_MACHINE_KIND_LABELS[kind]),
              group: "icon",
              on: kind === icon,
              systemImage: MACHINE_SYMBOLS[kind],
            }))}
            onSelect={(kind) => {
              if (!isEnvironmentMachineKind(kind)) return;
              void save(
                { environmentIcon: kind === detected ? null : kind },
                m(msg("Could not change the icon")),
              );
            }}
          />
        }
      />
      {mcpUrl === null ? null : (
        <ValueRow
          label={m(msg("Copy MCP URL"))}
          value={copied === mcpUrl ? m(msg("Copied")) : ""}
          onPress={() => {
            copyText(mcpUrl);
            setCopied(mcpUrl);
          }}
        />
      )}
    </GroupedSection>
  );
}

function useEnvironmentMcpUrl({ entry }: EnvironmentPresentation, connected: boolean) {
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
