import { PluginAccountSyncSettings, PluginSkillsSettings } from "./PluginProviderSettings";
import { useEnvironmentQuery } from "../../state/query";
import { DraftSyncEnrollment } from "../../plugins/ComposerDraftSync";
import { PluginViewSettings } from "../../plugins/PluginViewSettings";
import { PluginAppearanceSettings } from "../../plugins/PluginAppearanceSettings";
import { PluginEncryptedRelaySettings } from "../../plugins/PluginEncryptedRelaySettings";
import { useAtomValue } from "@effect/atom-react";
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
import { T, useGT, Var } from "gt-react";
import { useRef, useState, type ReactNode } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { pluginEnvironment } from "../../rpc/plugins";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentPlugins } from "../../state/plugins";
import { useEnvironmentScope, useEnvironmentSessionStatus } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { PluginCollections } from "./PluginCollections";
import { DesktopPluginControls } from "./DesktopPluginControls";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function PluginsSettingsPanel() {
  const { scope, environments: scopedEnvironments } = useSettingsScope();
  const { environments } = useEnvironments();
  const gt = useGT();
  const eligible = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.plugins === true,
  );
  const needsEnvironment =
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    (scope.kind === "all" && scopedEnvironments.length > 1);
  const environment = eligible.find((entry) =>
    scope.kind === "environment"
      ? entry.environmentId === scope.environmentId
      : scopedEnvironments.some((scoped) => scoped.environmentId === entry.environmentId),
  );

  if (needsEnvironment && eligible.length > 0) {
    return (
      <SettingsScopeNotice
        target="environment"
        eligibleEnvironmentIds={eligible.map((entry) => entry.environmentId)}
      >
        {gt("Choose an environment to manage its plugins.")}
      </SettingsScopeNotice>
    );
  }
  if (!environment) {
    const loading = scopedEnvironments.some(
      (entry) => entry.connection.phase === "connected" && entry.serverConfig === null,
    );
    return (
      <SettingsPageContainer>
        <p className="text-body text-muted-foreground" role="status">
          {loading ? (
            <T>Checking plugin support…</T>
          ) : (
            <T>Connect an environment that supports plugins, or update its T3 Code server.</T>
          )}
        </p>
        <DesktopPluginControls />
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <EnvironmentPlugins
        key={environment.environmentId}
        environmentId={environment.environmentId}
        label={environment.label}
      />
    </SettingsPageContainer>
  );
}

function EnvironmentPlugins({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label: string;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const query = useEnvironmentPlugins(environmentId, "full");
  const sessionStatus = useEnvironmentSessionStatus(environmentId);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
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
  const canInstall = useAtomValue(pluginEnvironment.install.permissionAtom(environmentId));
  const canSetEnabled = useAtomValue(pluginEnvironment.setEnabled.permissionAtom(environmentId));
  const canRemove = useAtomValue(pluginEnvironment.remove.permissionAtom(environmentId));
  const install = useAtomCommand(pluginEnvironment.install, { reportFailure: false });
  const setEnabled = useAtomCommand(pluginEnvironment.setEnabled, { reportFailure: false });
  const remove = useAtomCommand(pluginEnvironment.remove, { reportFailure: false });
  const [directory, setDirectory] = useState("");
  const [catalogSearch, setCatalogSearch] = useState("");
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  async function run(action: () => ReturnType<typeof install>) {
    if (pending.current) return false;
    pending.current = true;
    setBusy(true);
    setActionError(null);
    const result = await action();
    pending.current = false;
    setBusy(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setActionError(
        error instanceof Error ? error.message : gt("The plugin action failed. Try again."),
      );
    }
    return false;
  }

  const snapshot = query.data;
  if (!snapshot || query.error) {
    return (
      <SettingsSection {...setting("installed-plugins")}>
        <SettingsRow
          title={label}
          description={
            query.error ??
            (sessionStatus === "Failure"
              ? gt("Could not check plugin access.")
              : !query.canRead && sessionStatus === "Success"
                ? gt("You do not have permission to view plugins on this environment.")
                : gt("Loading plugins…"))
          }
          control={
            query.error ? (
              <Button size="xs" variant="secondary" onClick={query.refresh}>
                <T>Retry</T>
              </Button>
            ) : null
          }
        />
      </SettingsSection>
    );
  }

  const installedIds = new Set(snapshot.installed.map(({ manifest }) => manifest.id));
  const available = snapshot.catalog.filter(({ id }) => !installedIds.has(id));
  const search = catalogSearch.trim().toLowerCase();
  const matchingPlugins = available.filter(({ name, id, description }) =>
    [name, id, description].some((value) => value?.toLowerCase().includes(search)),
  );
  return (
    <>
      <p className="text-body text-muted-foreground">
        <T>
          Managing plugins on <Var>{label}</Var>.
        </T>
      </p>
      {!canInstall && (
        <p className="text-body text-muted-foreground">
          <T>This connection does not have permission to manage plugins.</T>
        </p>
      )}
      {busy && (
        <p className="text-body text-muted-foreground" role="status">
          <T>Updating plugins…</T>
        </p>
      )}
      {actionError && (
        <p className="text-body text-error-foreground" role="alert">
          {actionError}
        </p>
      )}
      <DesktopPluginControls installed={snapshot.installed} />
      {canInstall && (
        <SettingsSection title={gt("Install from a host directory")}>
          <SettingsRow
            title={gt("Plugin directory")}
            description={
              !canReadFiles
                ? gt("Installing from a host directory requires filesystem read permission.")
                : gt(
                    "Enter an absolute path to a directory containing t3-plugin.json on {environment}.",
                    { environment: label },
                  )
            }
            control={
              <form
                className="flex min-w-0 items-center gap-2"
                onSubmit={async (event) => {
                  event.preventDefault();
                  const path = directory.trim();
                  if (!path || !canInstall || !canReadFiles) return;
                  const installed = await run(() =>
                    install({ environmentId, input: { source: "local", directory: path } }),
                  );
                  if (installed) setDirectory("");
                }}
              >
                <Input
                  size="settings"
                  aria-label={gt("Plugin directory")}
                  value={directory}
                  onValueChange={setDirectory}
                  disabled={busy || !canReadFiles}
                />
                <Button
                  size="xs"
                  variant="secondary"
                  type="submit"
                  disabled={busy || !canReadFiles || !directory.trim()}
                >
                  <T>Install</T>
                </Button>
              </form>
            }
          />
        </SettingsSection>
      )}
      <SettingsSection {...setting("installed-plugins")}>
        {snapshot.installed.length === 0 && (
          <p className="px-4 py-3 text-body text-muted-foreground">
            <T>No plugins installed.</T>
          </p>
        )}
        {snapshot.installed.map(({ manifest, source, enabled }) => (
          <PluginRow
            key={manifest.id}
            manifest={manifest}
            canActivate={canActivate(manifest)}
            status={enabled ? gt("Enabled") : gt("Disabled")}
            source={source === "local" ? gt("Host directory") : gt("Catalog")}
            control={
              <div className="flex flex-wrap gap-2">
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!canSetEnabled || busy || (!enabled && !canActivate(manifest))}
                  aria-label={
                    enabled
                      ? gt("Disable {name}", { name: manifest.name })
                      : gt("Enable {name}", { name: manifest.name })
                  }
                  onClick={() =>
                    void run(() =>
                      setEnabled({ environmentId, input: { id: manifest.id, enabled: !enabled } }),
                    )
                  }
                >
                  {enabled ? <T>Disable</T> : <T>Enable</T>}
                </Button>
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!canRemove || busy}
                  aria-label={gt("Remove {name}", { name: manifest.name })}
                  onClick={async () => {
                    const confirmed = await requestConfirmDialog(
                      gt("Remove {name} from {environment}?", {
                        name: manifest.name,
                        environment: label,
                      }),
                      { variant: "destructive" },
                    );
                    if (confirmed)
                      await run(() => remove({ environmentId, input: { id: manifest.id } }));
                  }}
                >
                  <T>Remove</T>
                </Button>
              </div>
            }
          />
        ))}
      </SettingsSection>
      {canManageProviders &&
        snapshot.installed.flatMap(({ manifest, enabled }) =>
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
      {snapshot.installed.map(({ manifest, enabled }) =>
        enabled && manifest.contributes?.providerTools?.accountSync ? (
          <PluginAccountSyncSettings
            key={manifest.id}
            environmentId={environmentId}
            pluginId={manifest.id}
          />
        ) : null,
      )}
      {snapshot.installed.map(({ manifest, enabled }) =>
        enabled && manifest.contributes?.providerTools?.crossProviderSkills ? (
          <PluginSkillsSettings
            key={manifest.id}
            environmentId={environmentId}
            pluginId={manifest.id}
          />
        ) : null,
      )}
      {snapshot.installed.flatMap(({ manifest, enabled }) =>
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
      {snapshot.installed.some(
        ({ enabled, manifest }) =>
          enabled && manifest.contributes?.encryptedTransport === "pinned-ssh",
      ) && <PluginEncryptedRelaySettings />}
      {snapshot.installed.some(
        ({ enabled, manifest }) => enabled && manifest.contributes?.composerDraftSync,
      ) && <DraftSyncEnrollment environmentId={environmentId} />}
      {snapshot.installed.map(({ manifest, enabled }) =>
        enabled ? (
          <PluginViewSettings key={manifest.id} environmentId={environmentId} manifest={manifest} />
        ) : null,
      )}
      <PluginAppearanceSettings environmentId={environmentId} installed={snapshot.installed} />
      <SettingsSection {...setting("plugin-catalog")}>
        {available.length > 0 && (
          <div className="px-4 py-3">
            <Input
              type="search"
              aria-label={gt("Search")}
              placeholder={gt("Search")}
              value={catalogSearch}
              onValueChange={setCatalogSearch}
            />
          </div>
        )}
        {matchingPlugins.length === 0 && (
          <p className="px-4 py-3 text-body text-muted-foreground">
            {snapshot.catalog.length === 0 ? (
              <T>No plugins in this environment's catalog.</T>
            ) : (
              <T>No results here.</T>
            )}
          </p>
        )}
        {matchingPlugins.map((manifest) => (
          <PluginRow
            key={manifest.id}
            manifest={manifest}
            canActivate={canActivate(manifest)}
            control={
              <Button
                size="xs"
                variant="secondary"
                disabled={!canInstall || busy || !canActivate(manifest)}
                aria-label={gt("Install {name}", { name: manifest.name })}
                onClick={() =>
                  void run(() =>
                    install({ environmentId, input: { source: "catalog", id: manifest.id } }),
                  )
                }
              >
                <T>Install</T>
              </Button>
            }
          />
        ))}
      </SettingsSection>
    </>
  );
}

function PluginRow({
  manifest,
  canActivate,
  status,
  source,
  control,
}: {
  manifest: PluginClientManifest;
  canActivate: boolean;
  status?: string | undefined;
  source?: string;
  control?: ReactNode;
}) {
  return (
    <SettingsRow
      title={manifest.name}
      description={
        <>
          <span className="flex flex-wrap gap-x-3">
            <span className="break-all">{manifest.id}</span>
            <span>{manifest.version}</span>
            {source && <span>{source}</span>}
          </span>
          {manifest.description}
          {(manifest.activationScopes ?? pluginContributionScopes(manifest)).map((scope) => (
            <span className="block" key={scope}>
              {scope === AuthProvidersManageScope ? (
                <T>Manages provider, secret, or repository integrations.</T>
              ) : scope === AuthTerminalOperateScope ? (
                <T>Can run programs on the server.</T>
              ) : scope === AuthRelayConfigureScope ? (
                <T>Changes how this environment connects through a relay.</T>
              ) : (
                <T>Changes environment integrations or settings.</T>
              )}
            </span>
          ))}
          {manifest.contributes?.collections?.some(({ agentWritable }) => agentWritable) && (
            <span className="block">
              <T>Lets agents write records in their own thread.</T>
            </span>
          )}
          {!canActivate && (
            <span className="block">
              <T>Your connection lacks permission to enable this plugin.</T>
            </span>
          )}
        </>
      }
      status={status}
      control={control}
    />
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
      <SettingsRow
        title={gt("Inference status")}
        control={
          <Button onClick={refresh} disabled={isPending}>
            {gt("Refresh")}
          </Button>
        }
      />
      {error ? (
        <SettingsRow title={gt("Inference gateway unavailable. Check the host configuration.")} />
      ) : (
        <>
          {data?.servers.map((server) => (
            <SettingsRow
              key={server.id}
              title={server.name}
              description={
                <>
                  <span className="block">
                    {gt("{active} active, {queued} queued", {
                      active: server.active,
                      queued: server.queued,
                    })}
                  </span>
                  <span className="block">
                    {server.cachedTokens === undefined
                      ? gt("Prompt cache usage unavailable")
                      : gt("{count} cached tokens", { count: server.cachedTokens })}
                  </span>
                </>
              }
            />
          ))}
          {data && (
            <SettingsRow
              title={gt("Models")}
              description={data.models?.join(", ") || gt("Model catalog unavailable")}
            />
          )}
        </>
      )}
    </SettingsSection>
  );
}
