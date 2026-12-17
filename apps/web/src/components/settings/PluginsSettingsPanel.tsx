import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type PluginDescriptor,
  type PluginDiagnostic,
  type PluginId,
  type ServerConfig,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { Link } from "@tanstack/react-router";
import { FolderOpenIcon, PuzzleIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useRemoteOpenState } from "~/remoteOpen";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { shellEnvironment } from "~/state/shell";
import { useAtomCommand } from "~/state/use-atom-command";

import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";

const EMPTY_PLUGINS_LIST_ATOM = Atom.make<ReadonlyArray<PluginDescriptor>>([]).pipe(
  Atom.withLabel("plugins-settings:empty-plugins"),
);
const EMPTY_PLUGIN_DIAGNOSTICS_LIST_ATOM = Atom.make<ReadonlyArray<PluginDiagnostic>>([]).pipe(
  Atom.withLabel("plugins-settings:empty-diagnostics"),
);
const NULL_PLUGIN_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null).pipe(
  Atom.withLabel("plugins-settings:null-server-config"),
);

export interface PluginsSettingsViewProps {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel?: string | undefined;
  readonly plugins: ReadonlyArray<PluginDescriptor>;
  readonly diagnostics: ReadonlyArray<PluginDiagnostic>;
  readonly pluginsDirectoryPath: string | null;
  readonly canWriteSettings: boolean;
  readonly canOpenFolder: boolean;
  readonly pendingPluginIds: ReadonlySet<string>;
  readonly onTogglePlugin: (pluginId: PluginId, enabled: boolean) => void;
  readonly onOpenPluginsFolder: () => void;
}

const PLUGIN_DIAGNOSTIC_SEVERITY_LABELS = {
  error: msg("Error"),
  warning: msg("Warning"),
} as const;

const PLUGIN_DIAGNOSTIC_PHASE_LABELS = {
  discovery: msg({ context: "plugin lifecycle phase" })`Discovery`,
  manifest: msg({ context: "plugin lifecycle phase" })`Manifest`,
  activation: msg({ context: "plugin lifecycle phase" })`Activation`,
  conflict: msg({ context: "plugin lifecycle phase" })`Conflict`,
} as const;

export function PluginsSettingsView({
  environmentId,
  environmentLabel,
  plugins,
  diagnostics,
  pluginsDirectoryPath,
  canWriteSettings,
  canOpenFolder,
  pendingPluginIds,
  onTogglePlugin,
  onOpenPluginsFolder,
}: PluginsSettingsViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const hasSettingsScope = useOptionalSettingsScope() !== null;
  const seenDiagnosticKeys = new Map<string, number>();

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="plugins-directory"
        title={gt`Plugin directory`}
        icon={<PuzzleIcon className="size-4 text-muted-foreground" />}
        description={gt`Drop plugin folders containing a plugin.json manifest into this directory on the environment host to add editors or panels at runtime without rebuilding.`}
      >
        <SettingsRow
          title={gt`Plugins folder`}
          description={
            pluginsDirectoryPath ? (
              <code className="break-all font-mono text-xs">{pluginsDirectoryPath}</code>
            ) : (
              gt`Connect to an environment to inspect its plugins directory.`
            )
          }
          control={
            canOpenFolder ? (
              <Button size="xs" variant="outline" onClick={onOpenPluginsFolder}>
                <FolderOpenIcon className="size-3.5" />
                <T>Open folder</T>
              </Button>
            ) : null
          }
        />
      </SettingsSection>

      <SettingsSection
        id="plugins"
        title={gt`Installed plugins`}
        description={
          environmentLabel !== undefined ? (
            <T>
              Runtime plugins discovered on <Var>{environmentLabel}</Var>.
            </T>
          ) : undefined
        }
      >
        {plugins.length === 0 ? (
          <SettingsRow
            title={gt`No plugins installed`}
            description={gt`Add a plugin subfolder under the plugins directory to load contributed editors or panels.`}
          />
        ) : (
          plugins.map((plugin) => {
            const isPending = pendingPluginIds.has(plugin.id);
            const sidebarPanels = plugin.panels.filter((panel) => panel.location === "sidebar");
            return (
              <SettingsRow
                key={plugin.id}
                serverScoped={hasSettingsScope}
                settingKeys={["disabledPluginIds"]}
                title={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <span>{plugin.name}</span>
                    <span className="font-mono font-normal text-muted-foreground text-xs">
                      {plugin.id} · v{plugin.version}
                    </span>
                  </span>
                }
                description={
                  <span className="block space-y-1.5">
                    {plugin.description ? (
                      <span className="block">{plugin.description}</span>
                    ) : null}
                    <span className="flex flex-wrap gap-1.5">
                      {plugin.editors.map((editor) => (
                        <Badge key={`editor:${editor.id}`} variant="secondary">
                          <T>
                            Editor: <Var>{editor.label}</Var>
                          </T>
                        </Badge>
                      ))}
                      {plugin.panels.map((panel) => (
                        <Badge key={`panel:${panel.id}`} variant="outline">
                          <T>
                            Panel: <Var>{panel.title}</Var>
                          </T>
                        </Badge>
                      ))}
                      {plugin.permissions.length > 0 ? (
                        <Badge variant="outline">
                          <T>
                            Permissions: <Var>{plugin.permissions.join(", ")}</Var>
                          </T>
                        </Badge>
                      ) : null}
                    </span>
                  </span>
                }
                control={
                  <div className="flex items-center gap-2">
                    {environmentId !== null && plugin.enabled
                      ? sidebarPanels.map((panel) => (
                          <Button
                            key={`open:${panel.id}`}
                            size="xs"
                            variant="outline"
                            render={
                              <Link
                                to="/plugins/$environmentId/$pluginId/$panelId"
                                params={{
                                  environmentId,
                                  pluginId: plugin.id,
                                  panelId: panel.id,
                                }}
                              />
                            }
                          >
                            {panel.title}
                          </Button>
                        ))
                      : null}
                    <Switch
                      aria-label={gt`Enable ${{ plugin: plugin.name }}`}
                      checked={plugin.enabled}
                      disabled={!canWriteSettings || isPending || environmentId === null}
                      onCheckedChange={(checked) => onTogglePlugin(plugin.id, checked)}
                    />
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      {diagnostics.length > 0 ? (
        <SettingsSection
          id="plugin-diagnostics"
          title={gt`Plugin diagnostics`}
          description={gt`Validation warnings or errors from manifests in the plugins folder.`}
        >
          {diagnostics.map((diagnostic) => {
            const baseKey = `${diagnostic.directoryName ?? ""}:${diagnostic.pluginId ?? ""}:${diagnostic.phase}:${diagnostic.filePath ?? ""}:${diagnostic.message}`;
            const occurrence = seenDiagnosticKeys.get(baseKey) ?? 0;
            seenDiagnosticKeys.set(baseKey, occurrence + 1);
            const rowKey = occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`;
            return (
              <SettingsRow
                key={rowKey}
                title={
                  <span className="inline-flex items-center gap-2">
                    <span>{diagnostic.pluginId ?? diagnostic.directoryName ?? gt`Plugin`}</span>
                    <Badge variant={diagnostic.severity === "error" ? "destructive" : "secondary"}>
                      {messages(PLUGIN_DIAGNOSTIC_SEVERITY_LABELS[diagnostic.severity])}
                    </Badge>
                    <span className="font-mono font-normal text-muted-foreground text-xs">
                      {messages(PLUGIN_DIAGNOSTIC_PHASE_LABELS[diagnostic.phase])}
                    </span>
                  </span>
                }
                description={
                  <span className="block space-y-1">
                    <span className="block">{diagnostic.message}</span>
                    {diagnostic.filePath ? (
                      <code className="block break-all font-mono text-xs text-muted-foreground">
                        {diagnostic.filePath}
                      </code>
                    ) : null}
                  </span>
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}

export function PluginsSettingsPanel() {
  const gt = useGT();
  const messages = useMessages();
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const plugins = useAtomValue(
    environmentId !== null
      ? serverEnvironment.pluginsValueAtom(environmentId)
      : EMPTY_PLUGINS_LIST_ATOM,
  );
  const diagnostics = useAtomValue(
    environmentId !== null
      ? serverEnvironment.pluginDiagnosticsAtom(environmentId)
      : EMPTY_PLUGIN_DIAGNOSTICS_LIST_ATOM,
  );
  const serverConfig = useAtomValue(
    environmentId !== null
      ? serverEnvironment.configValueAtom(environmentId)
      : NULL_PLUGIN_SERVER_CONFIG_ATOM,
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const remoteOpenState = useRemoteOpenState(environmentId);
  const setPluginEnabled = useAtomCommand(serverEnvironment.setPluginEnabled, {
    reportFailure: false,
  });
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const [pendingPluginIds, setPendingPluginIds] = useState<ReadonlySet<string>>(() => new Set());

  const pluginsDirectoryPath = serverConfig?.pluginsDirectoryPath ?? null;
  const canOpenFolder =
    environmentId !== null &&
    pluginsDirectoryPath !== null &&
    remoteOpenState.mode === "local-exec" &&
    canOperateHost &&
    (serverConfig?.availableEditors.includes("file-manager") ?? false);

  const togglePlugin = async (pluginId: PluginId, enabled: boolean) => {
    if (environmentId === null) return;
    setPendingPluginIds((current) => new Set(current).add(pluginId));
    const result = await setPluginEnabled({
      environmentId,
      input: { pluginId, enabled },
    });
    setPendingPluginIds((current) => {
      const next = new Set(current);
      next.delete(pluginId);
      return next;
    });
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to update plugin`,
          description: thrownErrorMessage(result.cause, messages) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const openPluginsFolder = async () => {
    if (environmentId === null || pluginsDirectoryPath === null) return;
    const result = await openInEditor({
      environmentId,
      input: {
        cwd: pluginsDirectoryPath,
        editor: "file-manager",
        position: {},
      },
    });
    if (result._tag === "Failure") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Failed to open plugins folder`,
          description: thrownErrorMessage(result.cause, messages) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  return (
    <PluginsSettingsView
      environmentId={environmentId}
      environmentLabel={environment?.label}
      plugins={plugins}
      diagnostics={diagnostics}
      pluginsDirectoryPath={pluginsDirectoryPath}
      canWriteSettings={canWriteSettings}
      canOpenFolder={canOpenFolder}
      pendingPluginIds={pendingPluginIds}
      onTogglePlugin={(pluginId, enabled) => void togglePlugin(pluginId, enabled)}
      onOpenPluginsFolder={() => void openPluginsFolder()}
    />
  );
}
