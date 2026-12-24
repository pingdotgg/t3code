import { useNavigation } from "@react-navigation/native";
import {
  type DeviceSourceKind,
  deviceHubReadiness,
  deviceSourceMatrixRow,
  deviceSourceNote,
  deviceSwitchValue,
  deviceTools,
  type DeviceToolSummary,
} from "@t3tools/client-runtime/device-sources";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { DeviceConfigureInput } from "@t3tools/contracts/device";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { uuidv4 } from "../../lib/uuid";
import { EnvironmentMatrix } from "./components/EnvironmentMatrix";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { useDeviceSources } from "./useDeviceSources";

const SOURCE_ICONS = {
  local: "iphone",
  ssh: "desktopcomputer",
  eas: "cloud",
  simlock: "server.rack",
} as const satisfies Record<"local" | DeviceSourceKind, AppSymbolName>;

export function SettingsDevicesRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const devices = useDeviceSources();
  const { targets, members, rows, projectSelected } = devices;
  const [pending, setPending] = useState<"check" | DeviceToolSummary["tool"] | null>(null);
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

  const showFailures = (
    title: string,
    results: ReadonlyArray<{ readonly label: string; readonly error: unknown }>,
  ) => {
    if (results.length === 0) return true;
    Dialog.alert(
      title,
      results
        .map(({ label, error }) => {
          const reason =
            error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : String(error);
          return `${label}: ${reason}`;
        })
        .join("\n\n"),
    );
    return false;
  };

  /** Asks several environments at once, and names the ones that failed. */
  const onEach = async (
    title: string,
    ids: ReadonlyArray<string>,
    ask: (
      environmentId: (typeof members)[number]["environmentId"],
    ) => ReturnType<typeof devices.list> | ReturnType<typeof devices.configure>,
  ) => {
    const asked = members.filter(({ environmentId }) => ids.includes(environmentId));
    const results = await Promise.all(
      asked.map(async ({ environmentId, label }) => {
        const result = await ask(environmentId);
        return result._tag === "Failure"
          ? [{ label, error: squashAtomCommandFailure(result) }]
          : [];
      }),
    );
    return showFailures(title, results.flat());
  };
  const configure = async (
    values: { readonly hub?: boolean; readonly agent?: boolean },
    input: DeviceConfigureInput,
  ) => {
    setPicked((current) => ({ ...current, ...values }));
    setSaves((count) => count + 1);
    const done = await onEach(
      gt`Could not save device settings`,
      members.map(({ environmentId }) => environmentId),
      (environmentId) => devices.configure({ environmentId, input }),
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
  const askTools = async (during: NonNullable<typeof pending>, asked: Promise<unknown>) => {
    setPending(during);
    await asked;
    setPending(null);
  };

  const tools = deviceTools(members, m);
  const canInspect = members.filter(
    ({ settings, state }) => settings?.enableDeviceSupport && state?.supportsToolInspection,
  );
  const updateTool = ({ tool, outdated }: DeviceToolSummary) =>
    void askTools(
      tool,
      onEach(gt`Could not update the tool`, outdated, (environmentId) =>
        devices.list({ environmentId, input: { updateTool: tool } }),
      ),
    );

  const open = (kind: "local" | DeviceSourceKind, hostId: string, environmentId?: string) =>
    navigation.navigate("SettingsDeviceSource", {
      kind,
      hostId,
      ...(environmentId === undefined ? {} : { environmentId }),
    });
  const add = (kind: DeviceSourceKind) =>
    navigation.navigate("SettingsDeviceSource", { kind, hostId: uuidv4(), isNew: true });

  return (
    <SettingsScreen title={gt`Devices`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {members.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {devices.pending
              ? gt`Loading…`
              : projectSelected
                ? gt`Select a project with a checkout on a connected environment.`
                : gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          <>
            <SettingsSection
              footer={
                hubLock ??
                agentLock ??
                gt`Opens simulators and emulators in a thread, on these sources.`
              }
            >
              <SettingsSwitchRow
                label={gt`Use devices`}
                {...(hub === null
                  ? { subtitle: gt({ context: "values differ across targets" })`Mixed` }
                  : {})}
                value={hub === true}
                disabled={hubLock !== undefined}
                onValueChange={(enabled) =>
                  void configure(
                    enabled ? { hub: true } : { hub: false, agent: false },
                    enabled
                      ? { enabled, onboardingCompleted: true }
                      : { enabled, agentAccessEnabled: false },
                  )
                }
              />
              <SettingsSwitchRow
                label={gt`Agent access`}
                {...(agent === null
                  ? { subtitle: gt({ context: "values differ across targets" })`Mixed` }
                  : {})}
                value={agent === true}
                disabled={agentLock !== undefined || (!projectSelected && hub === false)}
                onValueChange={(enabled) => {
                  if (projectSelected)
                    void devices.write(() => ({ enableAgentDeviceAccess: enabled }));
                  else void configure({ agent: enabled }, { agentAccessEnabled: enabled });
                }}
              />
            </SettingsSection>
            {projectSelected || tools.length === 0 ? null : (
              <SettingsSection
                title={gt`Tool versions`}
                footer={gt`Tools update automatically when a device needs them.`}
              >
                {tools.map((summary) => (
                  <ListRow
                    key={summary.tool}
                    label={summary.label}
                    detail={m(summary.version)}
                    onPress={() => Dialog.alert(summary.label, summary.detail)}
                  />
                ))}
                {hubLock !== undefined
                  ? null
                  : tools
                      .filter((summary) => summary.outdated.length > 0)
                      .map((summary) => (
                        <ListActionRow
                          key={`update:${summary.tool}`}
                          label={gt`Update ${{ tool: summary.label }}`}
                          loading={pending === summary.tool}
                          disabled={busy || starting}
                          onPress={() => updateTool(summary)}
                        />
                      ))}
                {canInspect.length === 0 || hubLock !== undefined ? null : (
                  <ListActionRow
                    label={gt`Check versions`}
                    loading={pending === "check"}
                    disabled={busy || starting}
                    onPress={() =>
                      void askTools(
                        "check",
                        onEach(
                          gt`Could not check versions`,
                          canInspect.map(({ environmentId }) => environmentId),
                          (environmentId) =>
                            devices.list({ environmentId, input: { inspectOnly: true } }),
                        ),
                      )
                    }
                  />
                )}
              </SettingsSection>
            )}
            <EnvironmentMatrix
              title={gt`Device sources`}
              rows={rows.map((row) => deviceSourceMatrixRow(row, members))}
              environments={targets
                .filter(
                  ({ environment }, index) =>
                    targets.findIndex(
                      (other) => other.environment.environmentId === environment.environmentId,
                    ) === index,
                )
                .map(({ environment }) => ({
                  environmentId: environment.environmentId,
                  label: environment.label,
                  machine: resolveEnvironmentMachineKind(environment.serverConfig),
                  online: true,
                }))}
              renderIcon={({ source }) => (
                <SymbolView
                  name={SOURCE_ICONS[source.kind]}
                  size={22}
                  tintColorClassName="accent-icon"
                  type="monochrome"
                />
              )}
              note={({ source }) => deviceSourceNote(source)}
              onOpen={({ source }) =>
                open(source.kind, source.host?.id ?? "local", source.only && [...source.only][0])
              }
            >
              {hubLock !== undefined ? null : (
                <Menu
                  actions={[
                    { id: "ssh", title: gt`Machine over SSH` },
                    ...(devices.supports.eas ? [{ id: "eas", title: gt`Expo Simulators` }] : []),
                    ...(devices.supports.simlock
                      ? [{ id: "simlock", title: gt`Simlock pool` }]
                      : []),
                  ]}
                  onPressAction={({ nativeEvent }) => add(nativeEvent.event as DeviceSourceKind)}
                >
                  <ListActionRow icon="plus" label={gt`Add source`} onPress={() => {}} />
                </Menu>
              )}
            </EnvironmentMatrix>
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
