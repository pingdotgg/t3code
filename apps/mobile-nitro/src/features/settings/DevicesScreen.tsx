import {
  type DeviceSourceKind,
  deviceHubReadiness,
  deviceSourceMatrixRow,
  deviceSourceNote,
  deviceSwitchValue,
  deviceTools,
} from "@t3tools/client-runtime/device-sources";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DeviceConfigureInput } from "@t3tools/contracts/device";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { deviceEnvironment } from "../../state/device.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { ActionRow, Note, SettingsPage, ToggleRow, ValueRow } from "./controls.tsx";
import { EnvironmentMatrix } from "./EnvironmentMatrix.tsx";
import { useSettingsEnvironmentMenu } from "./EnvironmentPicker.tsx";
import { answerOf, useDeviceSources } from "./useDeviceSources.ts";

const SOURCE_ICONS = {
  local: "iphone",
  ssh: "desktopcomputer",
  eas: "cloud",
  simlock: "server.rack",
} as const satisfies Record<"local" | DeviceSourceKind, string>;

type Pending = "check" | "update-hub" | "update-agent" | null;

export function DevicesScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const environmentMenu = useSettingsEnvironmentMenu();
  const devices = useDeviceSources();
  const { targets, members, rows, projectSelected, onEach } = devices;
  const [pending, setPending] = useState<Pending>(null);
  const saved = {
    hub: deviceSwitchValue(members.map(({ settings }) => settings?.enableDeviceSupport === true)),
    agent: deviceSwitchValue(targets.map(({ settings }) => settings.enableAgentDeviceAccess)),
  };
  // What was just picked shows until every environment reports it, or one refuses. It is about
  // these environments only, so another choice in the filter starts without it.
  const scope = JSON.stringify([
    devices.projectLabel,
    ...members.map(({ environmentId }) => environmentId),
  ]);
  const [picked, setPicked] = useState<{
    readonly scope: string;
    readonly hub?: boolean | undefined;
    readonly agent?: boolean | undefined;
  }>({ scope });
  const [saves, setSaves] = useState(0);
  const hub = picked.hub ?? saved.hub;
  const agent = picked.agent ?? saved.agent;
  if (picked.scope !== scope) {
    setPicked({ scope });
  } else if (
    saves === 0 &&
    (picked.hub !== undefined || picked.agent !== undefined) &&
    hub === saved.hub &&
    agent === saved.agent
  ) {
    setPicked({ scope });
  }
  const starting = members.some(({ state }) => state && deviceHubReadiness(state).busy);
  const hubLock = devices.lockedReason("enableDeviceSupport");
  const agentLock = devices.lockedReason("enableAgentDeviceAccess");
  const busy = pending !== null;
  const mixed = m(msg("Mixed"));

  const configure = async (
    values: { readonly hub?: boolean; readonly agent?: boolean },
    input: DeviceConfigureInput,
  ) => {
    setPicked((current) => ({ ...current, ...values }));
    setSaves((count) => count + 1);
    const done = await onEach(
      m(msg("Could not save device settings")),
      members.map(({ environmentId }) => ({
        environmentId,
        ask: () => answerOf(deviceEnvironment.configure, { environmentId, input }),
      })),
    );
    setSaves((count) => count - 1);
    if (done) return;
    setPicked((current) =>
      current.scope !== scope
        ? current
        : {
            scope,
            hub: values.hub === undefined ? current.hub : undefined,
            agent: values.agent === undefined ? current.agent : undefined,
          },
    );
  };
  const askTools = (
    during: Pending,
    failure: string,
    ids: ReadonlyArray<EnvironmentId>,
    input: { readonly updateTool: "hub" | "agent" } | { readonly inspectOnly: true },
  ) => {
    setPending(during);
    void onEach(
      failure,
      ids.map((environmentId) => ({
        environmentId,
        ask: () => answerOf(deviceEnvironment.list, { environmentId, input }),
      })),
    ).finally(() => setPending(null));
  };

  const tools = projectSelected ? [] : deviceTools(members, m);
  const canInspect = members
    .filter(({ settings, state }) => settings?.enableDeviceSupport && state?.supportsToolInspection)
    .map(({ environmentId }) => environmentId);

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Devices")) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage lazy>
        {members.length === 0 ? (
          <Note key="empty">
            {devices.pending
              ? m(msg("Loading…"))
              : projectSelected
                ? m(msg("Select a project with a checkout on a connected environment."))
                : m(msg("Connect an environment to change its settings."))}
          </Note>
        ) : (
          <>
            <GroupedSection
              key="access"
              footer={
                hubLock ??
                agentLock ??
                m(msg("Opens simulators and emulators in a thread, on these sources."))
              }
            >
              <ToggleRow
                title={m(msg("Use devices"))}
                {...(hub === null ? { description: mixed } : {})}
                value={hub === true}
                disabled={hubLock !== undefined}
                onChange={(enabled) =>
                  void configure(
                    enabled ? { hub: true } : { hub: false, agent: false },
                    enabled
                      ? { enabled, onboardingCompleted: true }
                      : { enabled, agentAccessEnabled: false },
                  )
                }
              />
              <ToggleRow
                title={m(msg("Agent access"))}
                {...(agent === null ? { description: mixed } : {})}
                value={agent === true}
                disabled={agentLock !== undefined || (!projectSelected && hub === false)}
                onChange={(enabled) => {
                  if (projectSelected)
                    void devices.write(() => ({ enableAgentDeviceAccess: enabled }));
                  else void configure({ agent: enabled }, { agentAccessEnabled: enabled });
                }}
              />
            </GroupedSection>
            {tools.length === 0 ? null : (
              <GroupedSection
                key="tools"
                title={m(msg("Tool versions"))}
                footer={m(msg("Tools update automatically when a device needs them."))}
              >
                {tools.map((summary) => (
                  <ValueRow
                    key={summary.tool}
                    label={summary.label}
                    value={m(summary.version)}
                    chevron="right"
                    onPress={() => alert(summary.label, summary.detail)}
                  />
                ))}
                {hubLock !== undefined
                  ? null
                  : tools
                      .filter((summary) => summary.outdated.length > 0)
                      .map((summary) => (
                        <ActionRow
                          key={`update:${summary.tool}`}
                          title={m(msg`Update ${{ tool: summary.label }}`)}
                          busy={pending === `update-${summary.tool}`}
                          spinner
                          disabled={busy || starting}
                          onPress={() =>
                            askTools(
                              `update-${summary.tool}`,
                              m(msg("Could not update the tool")),
                              summary.outdated,
                              { updateTool: summary.tool },
                            )
                          }
                        />
                      ))}
                {canInspect.length === 0 || hubLock !== undefined ? null : (
                  <ActionRow
                    title={m(msg("Check versions"))}
                    busy={pending === "check"}
                    spinner
                    disabled={busy || starting}
                    onPress={() =>
                      askTools("check", m(msg("Could not check versions")), canInspect, {
                        inspectOnly: true,
                      })
                    }
                  />
                )}
              </GroupedSection>
            )}
            <EnvironmentMatrix
              key="sources"
              title={m(msg("Device sources"))}
              rows={rows.map((row) => deviceSourceMatrixRow(row, members))}
              environments={devices.environments.map((environment) => ({
                environmentId: environment.environmentId,
                label: environment.label,
                machine: resolveEnvironmentMachineKind(environment.serverConfig),
                online: true,
              }))}
              renderIcon={({ source }) => (
                <Icon name={SOURCE_ICONS[source.kind]} size={22} color={theme.icon} />
              )}
              note={({ source }) => deviceSourceNote(source)}
              onOpen={({ source }) => {
                const environmentId = source.only && [...source.only][0];
                navigation.push("DeviceSource", {
                  kind: source.kind,
                  hostId: source.host?.id ?? "local",
                  ...(environmentId === undefined ? {} : { environmentId }),
                });
              }}
            >
              {hubLock !== undefined ? null : (
                <View key="add">
                  <ActionRow icon="plus" title={m(msg("Add source"))} onPress={() => {}} />
                  <MenuOverlay
                    accessibilityTitle={m(msg("Add source"))}
                    items={[
                      { id: "ssh", title: m(msg("Machine over SSH")), group: "add", on: false },
                      ...(devices.supports.eas
                        ? [
                            {
                              id: "eas",
                              title: m(msg("Expo Simulators")),
                              group: "add",
                              on: false,
                            },
                          ]
                        : []),
                      ...(devices.supports.simlock
                        ? [
                            {
                              id: "simlock",
                              title: m(msg("Simlock pool")),
                              group: "add",
                              on: false,
                            },
                          ]
                        : []),
                    ]}
                    onSelect={(kind) =>
                      navigation.push("DeviceSource", {
                        kind: kind as DeviceSourceKind,
                        hostId: randomUUID(),
                        isNew: true,
                      })
                    }
                  />
                </View>
              )}
            </EnvironmentMatrix>
          </>
        )}
      </SettingsPage>
    </View>
  );
}
