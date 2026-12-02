import { useAtomValue } from "@effect/atom-react";
import {
  DESIGN_TOOL_PRESETS,
  DESIGN_TOOL_STATUS,
  PEN_DESIGN_TOOL,
  designToolDescription,
  designToolNextStep,
  designToolStatus,
  penDesignToolInstructions,
  type DesignToolPreset,
} from "@t3tools/client-runtime/design-tools";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { isManagedSettingPath, type EnvironmentId, type McpServerConfig } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

export function SettingsDesignToolsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { selectedTargets, selectedProjectKey } = useSettingsEnvironmentFilter();
  const firstId = selectedTargets[0]?.environmentId ?? null;
  const [selectedId, setSelectedId] = useState<EnvironmentId | null>(firstId);
  if (selectedId === null && firstId !== null) setSelectedId(firstId);
  const environment = selectedTargets.find((entry) => entry.environmentId === selectedId);

  return (
    <SettingsScreen
      title={gt`Design tools`}
      menus={
        selectedTargets.length > 1 || (environment === undefined && selectedTargets.length > 0)
          ? [
              {
                title: gt`Environment`,
                icon: "desktopcomputer",
                items: selectedTargets.map((entry) => ({
                  id: entry.environmentId,
                  title: entry.label,
                  selected: entry === environment,
                  onPress: () => setSelectedId(entry.environmentId),
                })),
              },
            ]
          : undefined
      }
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {environment ? (
          <>
            {DESIGN_TOOL_PRESETS.map((preset) => (
              <DesignToolCard
                key={`${environment.environmentId}:${preset.name}`}
                preset={preset}
                environment={environment}
                projectSelected={selectedProjectKey !== null}
              />
            ))}
            <PenDesignToolCard environment={environment.label} />
          </>
        ) : (
          <SettingsSection>
            <ListRowLayout label={gt`Select a connected environment.`} />
          </SettingsSection>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function PenDesignToolCard({ environment }: { readonly environment: string }) {
  const gt = useGT();
  const m = useMessages();
  const { setup, nextStep } = penDesignToolInstructions(environment);
  return (
    <SettingsSection title={m(PEN_DESIGN_TOOL.title)}>
      <ListRowLayout
        label={m(PEN_DESIGN_TOOL.heading)}
        description={`${m(setup)}\n${m(nextStep)}`}
      />
      <ListActionRow
        label={gt`Docs`}
        icon="arrow.up.right"
        onPress={async () => {
          if (!(await tryOpenExternalUrl(PEN_DESIGN_TOOL.docsUrl)))
            Dialog.alert(gt`Could not open link`);
        }}
      />
    </SettingsSection>
  );
}

function DesignToolCard({
  preset,
  environment,
  projectSelected,
}: {
  readonly preset: DesignToolPreset;
  readonly environment: SettingsTarget;
  readonly projectSelected: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, label, serverConfig } = environment;
  const { name, transport } = preset;
  const title = m(preset.title);
  const saved = serverConfig.settings.mcpServers[name];
  const status = designToolStatus(saved, transport);
  const canWrite = useAtomValue(
    serverEnvironment.updateDesignTool.permissionAtom(environmentId, { patch: { mcpServers: {} } }),
  );
  const policy = serverConfig.managedPolicy;
  const restriction = projectSelected
    ? gt`Environment-wide setting. Select All projects to change it.`
    : policy && isManagedSettingPath(policy, `mcpServers.${name}`)
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : !canWrite
        ? gt`This connection lacks permission to manage design tools.`
        : null;
  const saveInFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateDesignTool, { reportFailure: true });
  const disabled = saving || restriction !== null;

  async function save(next: McpServerConfig | null) {
    if (disabled || status === "custom" || saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    const result = await update({
      environmentId,
      input: { name, previous: saved ?? null, patch: { mcpServers: { [name]: next } } },
    }).finally(() => {
      saveInFlight.current = false;
      setSaving(false);
    });
    if (isAtomCommandInterrupted(result)) return;
    if (result._tag === "Failure" || !Equal.equals(result.value.mcpServers[name] ?? null, next)) {
      Dialog.alert(gt`Could not save this design tool.`);
    }
  }

  const statusLabel = m(DESIGN_TOOL_STATUS[status]);
  const description = m(designToolDescription(preset, label, status));
  return (
    <SettingsSection
      title={title}
      trailing={
        restriction && status !== "custom" ? (
          <RowPressable
            accessibilityRole="button"
            accessibilityLabel={restriction}
            onPress={() => Dialog.alert(title, restriction)}
            className="min-h-11 min-w-11 items-center justify-center"
          >
            <SymbolView name="exclamationmark.circle" size={16} tintColorClassName="accent-icon" />
          </RowPressable>
        ) : null
      }
    >
      {saved && status !== "custom" ? (
        <>
          <SettingsSwitchRow
            label={statusLabel}
            subtitle={
              status === "enabled"
                ? `${description}\n${m(designToolNextStep(preset))}`
                : description
            }
            value={saved.enabled}
            disabled={disabled}
            onValueChange={(enabled) => void save({ ...saved, enabled })}
          />
          <ListActionRow
            label={gt`Remove`}
            icon="trash"
            disabled={disabled}
            onPress={() => void save(null)}
          />
        </>
      ) : (
        <>
          <ListRowLayout label={statusLabel} description={description} />
          {status === "missing" ? (
            <ListActionRow
              label={gt`Add`}
              icon="plus"
              disabled={disabled}
              onPress={() => void save({ enabled: true, transport })}
            />
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}
