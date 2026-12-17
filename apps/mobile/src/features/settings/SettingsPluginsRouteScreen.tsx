import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type PluginDescriptor,
  type PluginDiagnostic,
  type PluginId,
} from "@t3tools/contracts";
import { useState } from "react";
import { T, useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

function summarizePluginContributions(
  plugin: PluginDescriptor,
  gt: ReturnType<typeof useGT>,
): string | undefined {
  const parts: Array<string> = [];
  if (plugin.description) parts.push(plugin.description);
  if (plugin.editors.length > 0) {
    parts.push(
      gt`Editors: ${{ editors: plugin.editors.map((editor) => editor.label).join(", ") }}`,
    );
  }
  if (plugin.panels.length > 0) {
    parts.push(gt`Panels: ${{ panels: plugin.panels.map((panel) => panel.title).join(", ") }}`);
  }
  if (plugin.permissions.length > 0) {
    parts.push(gt`Permissions: ${{ permissions: plugin.permissions.join(", ") }}`);
  }
  parts.push(`${plugin.id} · v${plugin.version}`);
  return parts.join("\n");
}

function formatDiagnosticPhase(
  phase: PluginDiagnostic["phase"],
  gt: ReturnType<typeof useGT>,
): string {
  switch (phase) {
    case "discovery":
      return gt`Discovery`;
    case "manifest":
      return gt`Manifest`;
    case "activation":
      return gt`Activation`;
    case "conflict":
      return gt`Conflict`;
  }
}

function EnvironmentPluginsSection({
  environmentId,
  environmentLabel,
  showEnvironmentHeader,
  canWriteSettings,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentHeader: boolean;
  readonly canWriteSettings: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const plugins = useAtomValue(serverEnvironment.pluginsValueAtom(environmentId));
  const diagnostics = useAtomValue(serverEnvironment.pluginDiagnosticsAtom(environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const setPluginEnabled = useAtomCommand(serverEnvironment.setPluginEnabled, {
    reportFailure: false,
  });
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());

  const togglePlugin = async (pluginId: PluginId, enabled: boolean) => {
    if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) return;
    setPendingIds((current) => new Set(current).add(pluginId));
    const result = await setPluginEnabled({
      environmentId,
      input: { pluginId, enabled },
    });
    setPendingIds((current) => {
      const next = new Set(current);
      next.delete(pluginId);
      return next;
    });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Failed to update plugin`,
        failure instanceof Error
          ? (errorDisplayMessage(failure, messages) ?? failure.message)
          : gt`The action could not be completed.`,
      );
    }
  };

  const sidebarPanels = plugins.flatMap((plugin) =>
    plugin.enabled
      ? plugin.panels
          .filter((panel) => panel.location === "sidebar")
          .map((panel) => ({ plugin, panel }))
      : [],
  );

  return (
    <>
      <SettingsSection
        title={showEnvironmentHeader ? environmentLabel : gt`Installed plugins`}
        footer={
          serverConfig?.pluginsDirectoryPath
            ? gt`Plugins directory: ${{ path: serverConfig.pluginsDirectoryPath }}`
            : undefined
        }
      >
        {plugins.length === 0 ? (
          <ListRowLayout
            icon="cube"
            label={gt`No plugins installed`}
            description={gt`Drop plugin folders into the host plugins directory to load them at runtime.`}
          />
        ) : (
          plugins.map((plugin) => (
            <SettingsSwitchRow
              key={plugin.id}
              icon="cube"
              label={plugin.name}
              subtitle={summarizePluginContributions(plugin, gt)}
              value={plugin.enabled}
              disabled={!canWriteSettings || pendingIds.has(plugin.id)}
              onValueChange={(checked) => void togglePlugin(plugin.id, checked)}
            />
          ))
        )}
      </SettingsSection>

      {sidebarPanels.length > 0 ? (
        <SettingsSection title={gt`Open plugin panels`}>
          {sidebarPanels.map(({ plugin, panel }) => (
            <SettingsRow
              key={`${plugin.id}:${panel.id}`}
              icon="cube"
              label={panel.title}
              value={plugin.name}
              onPress={() =>
                navigation.navigate("ThreadPluginPanel", {
                  environmentId: String(environmentId),
                  pluginId: String(plugin.id),
                  panelId: String(panel.id),
                })
              }
            />
          ))}
        </SettingsSection>
      ) : null}

      {diagnostics.length > 0 ? (
        <SettingsSection title={gt`Plugin diagnostics`}>
          {diagnostics.map((diagnostic: PluginDiagnostic) => {
            const pluginName =
              diagnostic.pluginId ?? diagnostic.directoryName ?? gt`Unknown plugin`;
            const severity = diagnostic.severity === "error" ? gt`error` : gt`warning`;
            return (
              <ListRowLayout
                key={`${diagnostic.pluginId ?? ""}:${diagnostic.directoryName ?? ""}:${diagnostic.phase}:${diagnostic.filePath ?? ""}:${diagnostic.severity}:${diagnostic.message}`}
                icon="exclamationmark.triangle"
                tone={diagnostic.severity === "error" ? "danger" : "default"}
                label={gt`${{ plugin: pluginName }} (${{ severity }})`}
                description={diagnostic.message}
                detail={formatDiagnosticPhase(diagnostic.phase, gt)}
              />
            );
          })}
        </SettingsSection>
      ) : null}
    </>
  );
}

export function SettingsPluginsRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);

  return (
    <SettingsScreen title={gt`Plugins`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 px-5 pt-4 pb-8"
      >
        {selectedTargets.length === 0 ? (
          <SettingsSection>
            <Text className="px-4 py-3 text-sm text-foreground-muted">
              <T>Connect an environment to inspect and manage its runtime plugins.</T>
            </Text>
          </SettingsSection>
        ) : (
          selectedTargets.map((target) => (
            <EnvironmentPluginsSection
              key={target.environmentId}
              environmentId={target.environmentId}
              environmentLabel={target.label}
              showEnvironmentHeader={selectedTargets.length > 1}
              canWriteSettings={writableEnvironments.has(target.environmentId)}
            />
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
