import { PluginAccountSyncSettings, PluginSkillsSettings } from "./PluginProviderSettings";
import { useEnvironmentQuery } from "../../state/query";
import { DraftSyncEnrollment } from "../threads/ComposerDraftSync";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  AuthRelayConfigureScope,
  AuthSettingsWriteScope,
  AuthTerminalOperateScope,
  pluginContributionScopes,
  type EnvironmentId,
  type PluginClientManifest,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { pluginEnvironment, useEnvironmentPlugins } from "../../state/plugins";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { PluginCollections } from "./PluginCollections";
import { SettingsSection } from "./components/SettingsSection";

export function EnvironmentPluginsSection({
  environmentId,
  connected,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
}) {
  const gt = useGT();
  const { supported, canRead, result, subscription } = useEnvironmentPlugins(
    connected ? environmentId : null,
    "full",
  );
  const canInstall = useAtomValue(pluginEnvironment.install.permissionAtom(environmentId));
  const canSetEnabled = useAtomValue(pluginEnvironment.setEnabled.permissionAtom(environmentId));
  const canRemove = useAtomValue(pluginEnvironment.remove.permissionAtom(environmentId));
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const refresh = useAtomRefresh(subscription);
  const install = useAtomCommand(pluginEnvironment.install, { reportFailure: false });
  const setEnabled = useAtomCommand(pluginEnvironment.setEnabled, { reportFailure: false });
  const remove = useAtomCommand(pluginEnvironment.remove, { reportFailure: false });
  const [directory, setDirectory] = useState("");
  const [catalogSearch, setCatalogSearch] = useState("");
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canConfigureRelay = useEnvironmentScope(environmentId, AuthRelayConfigureScope);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const contributionAccess = {
    [AuthProvidersManageScope]: canManageProviders,
    [AuthRelayConfigureScope]: canConfigureRelay,
    [AuthTerminalOperateScope]: canOperateTerminal,
    [AuthSettingsWriteScope]: canWriteSettings,
  };
  const canActivate = (manifest: PluginClientManifest) =>
    (manifest.activationScopes ?? pluginContributionScopes(manifest)).every(
      (scope) => contributionAccess[scope],
    );

  async function run(action: () => ReturnType<typeof install>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const response = await action();
    pendingRef.current = false;
    setPending(false);
    if (response._tag === "Success") return true;
    if (!isAtomCommandInterrupted(response)) {
      const cause = squashAtomCommandFailure(response);
      setError(cause instanceof Error ? cause.message : gt("The plugin action failed. Try again."));
    }
    return false;
  }

  async function installLocal() {
    const path = directory.trim();
    if (!path || pending || !canInstall || !canReadFiles) return;
    const installed = await run(() =>
      install({ environmentId, input: { source: "local", directory: path } }),
    );
    if (installed) setDirectory("");
  }

  function confirmRemove(id: string, name: string) {
    Dialog.alert(gt("Remove {plugin}?", { plugin: name }), undefined, [
      { text: gt("Cancel"), style: "cancel" },
      {
        text: gt("Remove"),
        style: "destructive",
        onPress: () => void run(() => remove({ environmentId, input: { id } })),
      },
    ]);
  }

  if (!connected || !supported) return null;
  if (!canRead) {
    return (
      <SettingsSection title={gt("Plugins")}>
        <Text className="p-4 text-sm text-foreground-muted">
          {gt("This connection does not have permission to view plugins.")}
        </Text>
      </SettingsSection>
    );
  }

  if (result._tag !== "Success") {
    return (
      <SettingsSection title={gt("Plugins")}>
        {result._tag === "Failure" ? (
          <ListActionRow label={gt("Retry loading plugins")} onPress={refresh} />
        ) : (
          <Text className="p-4 text-sm text-foreground-muted">{gt("Loading plugins…")}</Text>
        )}
      </SettingsSection>
    );
  }

  function describe(manifest: PluginClientManifest) {
    const capabilities = (manifest.activationScopes ?? pluginContributionScopes(manifest)).map(
      (scope) => {
        switch (scope) {
          case AuthProvidersManageScope:
            return gt("Manages provider, secret, or repository integrations.");
          case AuthTerminalOperateScope:
            return gt("Can run programs on the server.");
          case AuthRelayConfigureScope:
            return gt("Changes how this environment connects through a relay.");
          case AuthSettingsWriteScope:
            return gt("Changes environment integrations or settings.");
        }
      },
    );
    const version = gt("Version {version}", { version: manifest.version });
    return [
      version,
      manifest.description,
      ...capabilities,
      manifest.contributes?.collections?.some(({ agentWritable }) => agentWritable)
        ? gt("Lets agents write records in their own thread.")
        : undefined,
      !canActivate(manifest)
        ? gt("Your connection lacks permission to enable this plugin.")
        : undefined,
    ]
      .filter(Boolean)
      .join("\n");
  }

  const { installed, catalog } = result.value;
  const installedIds = new Set(installed.map(({ manifest }) => manifest.id));
  const available = catalog.filter(({ id }) => !installedIds.has(id));
  const search = catalogSearch.trim().toLowerCase();
  const matchingPlugins = available.filter(({ name, id, description }) =>
    [name, id, description].some((value) => value?.toLowerCase().includes(search)),
  );
  return (
    <View className="gap-4">
      {canInstall ? (
        <SettingsSection
          title={gt("Install from server directory")}
          footer={
            canReadFiles
              ? undefined
              : gt("Installing from a host directory requires filesystem read permission.")
          }
        >
          <View className="gap-3 p-4">
            <AppTextInput
              accessibilityLabel={gt("Plugin directory on the server")}
              placeholder={gt("Plugin directory on the server")}
              className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
              autoCapitalize="none"
              autoCorrect={false}
              value={directory}
              editable={!pending && canReadFiles}
              onChangeText={setDirectory}
              onSubmitEditing={installLocal}
              returnKeyType="done"
            />
            <Button
              label={gt("Install plugin")}
              disabled={pending || !canReadFiles || !directory.trim()}
              onPress={installLocal}
            />
          </View>
        </SettingsSection>
      ) : null}
      {error ? (
        <Text
          selectable
          accessibilityLiveRegion="polite"
          className="px-2 text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
      <SettingsSection
        title={gt("Installed plugins")}
        footer={
          canSetEnabled
            ? undefined
            : gt("This connection does not have permission to manage plugins.")
        }
      >
        {installed.length === 0 ? (
          <Text className="p-4 text-sm text-foreground-muted">{gt("No plugins installed.")}</Text>
        ) : (
          installed.map(({ manifest, enabled }) => (
            <View key={manifest.id}>
              <ListToggleRow
                label={manifest.name}
                description={describe(manifest)}
                value={enabled}
                disabled={pending || !canSetEnabled || (!enabled && !canActivate(manifest))}
                onValueChange={(nextEnabled) =>
                  void run(() =>
                    setEnabled({ environmentId, input: { id: manifest.id, enabled: nextEnabled } }),
                  )
                }
              />
              {canRemove ? (
                <ListActionRow
                  label={gt("Remove {plugin}", { plugin: manifest.name })}
                  tone="danger"
                  disabled={pending}
                  onPress={() => confirmRemove(manifest.id, manifest.name)}
                />
              ) : null}
            </View>
          ))
        )}
      </SettingsSection>
      {canManageProviders &&
        installed.flatMap(({ manifest, enabled }) =>
          enabled
            ? (manifest.contributes?.inferenceEndpoints ?? []).map((endpoint) => (
                <InferenceEndpointSettings
                  key={`${manifest.id}:${endpoint.id}`}
                  environmentId={environmentId}
                  pluginId={manifest.id}
                  endpointId={endpoint.id}
                  name={endpoint.name}
                />
              ))
            : [],
        )}
      {installed.map(({ manifest, enabled }) =>
        enabled && manifest.contributes?.providerTools?.accountSync ? (
          <PluginAccountSyncSettings
            key={manifest.id}
            environmentId={environmentId}
            pluginId={manifest.id}
          />
        ) : null,
      )}
      {installed.map(({ manifest, enabled }) =>
        enabled && manifest.contributes?.providerTools?.crossProviderSkills ? (
          <PluginSkillsSettings
            key={manifest.id}
            environmentId={environmentId}
            pluginId={manifest.id}
          />
        ) : null,
      )}
      {installed.flatMap(({ manifest, enabled }) =>
        enabled
          ? (manifest.contributes?.collections ?? []).map((collection) => (
              <PluginCollections
                key={`${manifest.id}:${collection.id}`}
                environmentId={environmentId}
                pluginId={manifest.id}
                collection={collection}
              />
            ))
          : [],
      )}
      <SettingsSection title={gt("Available plugins")}>
        {available.length > 0 && (
          <View className="px-4 py-3">
            <AppTextInput
              accessibilityLabel={gt("Search", { $context: "search field placeholder" })}
              placeholder={gt("Search", { $context: "search field placeholder" })}
              className="min-h-11 rounded-xl bg-card px-3 text-base text-foreground"
              autoCapitalize="none"
              autoCorrect={false}
              value={catalogSearch}
              onChangeText={setCatalogSearch}
              returnKeyType="search"
            />
          </View>
        )}
        {matchingPlugins.length === 0 ? (
          <Text className="p-4 text-sm text-foreground-muted">
            {search ? gt("No results here.") : gt("No plugins available.")}
          </Text>
        ) : (
          matchingPlugins.map((manifest) => (
            <ListActionRow
              key={manifest.id}
              label={gt("Install {plugin}", { plugin: manifest.name })}
              description={describe(manifest)}
              disabled={pending || !canInstall || !canActivate(manifest)}
              onPress={() =>
                void run(() =>
                  install({ environmentId, input: { source: "catalog", id: manifest.id } }),
                )
              }
            />
          ))
        )}
      </SettingsSection>
      {installed.some(
        ({ enabled, manifest }) => enabled && manifest.contributes?.composerDraftSync,
      ) && <DraftSyncEnrollment environmentId={environmentId} />}
    </View>
  );
}

function InferenceEndpointSettings({
  environmentId,
  pluginId,
  endpointId,
  name,
}: {
  environmentId: EnvironmentId;
  pluginId: string;
  endpointId: string;
  name: string;
}) {
  const gt = useGT();
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    pluginEnvironment.inference({ environmentId, input: { pluginId, endpointId } }),
  );
  return (
    <SettingsSection title={name}>
      <Button label={gt("Refresh")} onPress={refresh} disabled={isPending} />
      {error ? (
        <Text className="p-3">
          {gt("Inference gateway unavailable. Check the host configuration.")}
        </Text>
      ) : (
        <>
          {data?.servers.map((server) => (
            <View key={server.id} className="p-3">
              <Text>{server.name}</Text>
              <Text>
                {gt("{active} active, {queued} queued", {
                  active: server.active,
                  queued: server.queued,
                })}
              </Text>
              <Text>
                {server.cachedTokens === undefined
                  ? gt("Prompt cache usage unavailable")
                  : gt("{count} cached tokens", { count: server.cachedTokens })}
              </Text>
            </View>
          ))}
          {data && (
            <View className="p-3">
              <Text>{gt("Models")}</Text>
              <Text>{data.models?.join(", ") || gt("Model catalog unavailable")}</Text>
            </View>
          )}
        </>
      )}
    </SettingsSection>
  );
}
