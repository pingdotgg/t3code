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
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import {
  ENVIRONMENT_MACHINE_SYMBOLS,
  EnvironmentMachineSymbol,
} from "../../components/EnvironmentMachineSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { serverEnvironment } from "../../state/server";
import { environmentSession, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";

/** The environment's name and icon, which its server keeps for every device, and its MCP address. */
export function EnvironmentIdentitySection({
  presentation,
}: {
  readonly presentation: EnvironmentPresentation;
}) {
  const gt = useGT();
  const m = useMessages();
  const showReason = useReasonAlert();
  const { entry, serverConfig } = presentation;
  const { environmentId, label } = entry.target;
  const connected = entry.enabled && presentation.connection.phase === "connected";
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const access = {
    environment: connected ? (serverConfig?.environment ?? null) : null,
    canWriteSettings,
  };
  const renameLock = environmentRenameLock(access, m);
  const iconLock = environmentIconLock(access, m);
  const detected = serverConfig?.environment.platform.machine ?? "server";
  const icon = resolveEnvironmentMachineKind(serverConfig);
  const [copied, setCopied] = useState<string | null>(null);
  const mcpUrl = useEnvironmentMcpUrl(presentation, connected);

  const save = async (patch: ServerSettingsPatch, title: string, retry?: () => void) => {
    const result = await updateSettings({ environmentId, input: { patch } });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    showReason(
      title,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        gt`The action could not be completed. Try again.`,
      retry,
    );
  };
  const rename = (typed: string) =>
    void Dialog.prompt({
      title: gt`Rename environment`,
      placeholder: gt`Machine name`,
      initialValue: typed,
      confirmText: gt`Save`,
      onConfirm: (value) => {
        const name = environmentNameToSave(value, label);
        if (name === null) return;
        void save({ environmentName: name }, gt`Could not rename ${{ environment: label }}`, () =>
          rename(value),
        );
      },
    });

  return (
    <SettingsSection
      // While disconnected, the page itself says to connect.
      footer={connected ? (renameLock ?? iconLock ?? undefined) : undefined}
    >
      <ListRow
        label={gt`Name`}
        detail={label}
        disabled={renameLock !== null}
        onPress={() => rename(label)}
      />
      <SettingsSelectRow
        label={gt`Icon`}
        value={m(ENVIRONMENT_MACHINE_KIND_LABELS[icon])}
        valueIcon={
          <EnvironmentMachineSymbol
            kind={icon}
            size={18}
            tintColorClassName="accent-foreground-muted"
          />
        }
        actions={
          iconLock !== null
            ? []
            : ENVIRONMENT_MACHINE_KINDS.map((kind) => ({
                id: kind,
                title: m(ENVIRONMENT_MACHINE_KIND_LABELS[kind]),
                image: ENVIRONMENT_MACHINE_SYMBOLS[kind],
                state: kind === icon ? ("on" as const) : undefined,
              }))
        }
        onSelect={(kind) => {
          if (!isEnvironmentMachineKind(kind)) return;
          void save(
            { environmentIcon: kind === detected ? null : kind },
            gt`Could not change the icon`,
          );
        }}
      />
      {mcpUrl === null ? null : (
        <ListActionRow
          label={gt`Copy MCP URL`}
          detail={copied === mcpUrl ? gt`Copied` : undefined}
          onPress={() =>
            void tryCopyTextWithHaptic(mcpUrl, { target: "MCP URL" }).then((done) => {
              if (done) setCopied(mcpUrl);
            })
          }
        />
      )}
    </SettingsSection>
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
