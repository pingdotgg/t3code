import { useAtomValue } from "@effect/atom-react";
import {
  canRemoveRoute,
  type ConnectionRoute,
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteLabelText,
  connectionRoutes,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useState } from "react";
import { Text, View } from "react-nitro-renderer";

import { openUrl } from "../../platform/native.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  describeOutdatedServer,
  environmentSession,
  serverEnvironment,
  updateOutdatedServer,
  useEnvironmentScope,
} from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ActionRow, ConfirmRow, Note, TextBlock } from "./controls.tsx";
import { checkEnvironmentUpdate } from "./environmentUpdate.ts";

function failureText(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success") return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error
    ? (errorDisplayMessage(failure) ?? failure.message)
    : "The action could not be completed. Try again.";
}

/** The saved routes in the order the client tries them, reorderable and removable. */
export function RoutesSection(props: { readonly environmentId: EnvironmentId }) {
  const theme = useTheme();
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(props.environmentId);
  const prepared = useAtomValue(
    environmentSession.preparedConnectionValueAtom(props.environmentId),
  );
  const presentation = useAtomValue(environmentPresentations.presentationAtom(props.environmentId));
  const [armed, setArmed] = useState<string | null>(null);
  if (entry === undefined) return null;
  const routes = connectionRoutes(entry);
  const ids = routes.map((route) => connectionRouteId(route.target));
  const connected = presentation?.connection.phase === "connected";
  const activeId =
    connected && Option.isSome(prepared) ? connectionRouteId(prepared.value.target) : null;
  const refused = new Set(presentation?.refusedRouteIds ?? []);

  const move = (from: number, to: number) => {
    if (to < 0 || to >= ids.length) return;
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    void runAtomCommand(appAtomRegistry, environmentCatalog.reorderRoutes, {
      environmentId: props.environmentId,
      routeIds: next,
    });
  };
  const remove = (route: ConnectionRoute) =>
    void runAtomCommand(appAtomRegistry, environmentCatalog.removeRoute, {
      environmentId: props.environmentId,
      routeId: connectionRouteId(route.target),
    });

  const arrow = (name: string, enabled: boolean, onPress: () => void) => (
    <Pressable onPress={enabled ? onPress : () => undefined} layout={{ padding: 6 }}>
      <Icon name={name} size={15} color={enabled ? theme.primary : theme.tertiary} />
    </Pressable>
  );

  return (
    <GroupedSection
      title="Routes"
      footer="Tried in this order. Add a route by pairing this environment again with a link from another network."
    >
      {routes.map((route, index) => {
        const id = ids[index]!;
        const status =
          id === activeId ? "In use" : refused.has(id) ? "Refused the connection" : undefined;
        const subtitle = [connectionRouteAddress(route), status].filter(Boolean).join(" · ");
        return (
          <GroupedRow
            key={id}
            title={connectionRouteLabelText(route)}
            {...(subtitle === "" ? {} : { subtitle })}
            accessory={
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                {arrow("chevron.up", index > 0, () => move(index, index - 1))}
                {arrow("chevron.down", index < routes.length - 1, () => move(index, index + 1))}
                {canRemoveRoute(routes, route) ? (
                  <Pressable
                    onPress={() => {
                      if (armed === id) {
                        setArmed(null);
                        remove(route);
                      } else setArmed(id);
                    }}
                    layout={{ padding: 6 }}
                  >
                    {armed === id ? (
                      <Text fontSize={15} color={theme.danger}>
                        Remove
                      </Text>
                    ) : (
                      <Icon name="minus.circle" size={17} color={theme.danger} />
                    )}
                  </Pressable>
                ) : null}
              </View>
            }
          />
        );
      })}
    </GroupedSection>
  );
}

function supportsEnvironmentUpdate(capabilities: {
  readonly serverSelfUpdate?: string | undefined;
  readonly desktopAppUpdate?: boolean | undefined;
}) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

/** The T3 Code version on the environment, a release check and the update itself. */
export function ServerUpdateSection(props: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly outdated: boolean;
}) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const state = useAtomValue(serverEnvironment.updateStateAtom(props.environmentId));
  const canMaintain = useEnvironmentScope(props.environmentId, AuthEnvironmentMaintainScope);
  const [check, setCheck] = useState<{
    readonly fromVersion: string;
    readonly targetVersion: string | null;
  } | null>(null);
  const [busy, setBusy] = useState<"check" | "update" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const version = config?.environment.serverVersion ?? check?.fromVersion ?? null;
  const capabilities = config?.environment.capabilities;
  const managedPolicy = config?.managedPolicy;
  const supportUrl = managedPolicy?.supportUrl;
  // The server refuses checks and installs; say so instead of offering them.
  const updatesDenial = managedUpdatesDenial(managedPolicy);
  const running = state.status === "running";
  const release = check !== null && check.fromVersion === version ? check : null;
  const canUpdate = props.outdated
    ? true
    : props.connected &&
      canMaintain &&
      capabilities !== undefined &&
      supportsEnvironmentUpdate(capabilities);

  const runCheck = async () => {
    if (busy !== null || running) return;
    setBusy("check");
    setError(null);
    setNotice(null);
    let fromVersion = version;
    if (props.outdated || fromVersion === null) {
      const described = await runAtomCommand(
        appAtomRegistry,
        describeOutdatedServer,
        props.environmentId,
      );
      if (described._tag !== "Success") {
        setBusy(null);
        setError(failureText(described));
        return;
      }
      fromVersion = described.value.serverVersion;
    }
    const result = await runAtomCommand(appAtomRegistry, checkEnvironmentUpdate, fromVersion);
    setBusy(null);
    if (result._tag === "Success") setCheck({ fromVersion, targetVersion: result.value });
    else setError(failureText(result));
  };

  const runUpdate = async (targetVersion: string, fromVersion: string) => {
    if (busy !== null || running) return;
    setBusy("update");
    setError(null);
    const result = props.outdated
      ? await runAtomCommand(appAtomRegistry, updateOutdatedServer, {
          environmentId: props.environmentId,
          input: { targetVersion },
          fromVersion,
        })
      : await runAtomCommand(appAtomRegistry, serverEnvironment.updateServer, {
          environmentId: props.environmentId,
          input: { targetVersion },
        });
    setBusy(null);
    if (result._tag === "Success") setNotice(`Updated to ${targetVersion}.`);
    else setError(failureText(result));
  };

  const status = running
    ? state.stage === "resuming"
      ? "Restarting and reconnecting…"
      : state.stage === "installing"
        ? "Installing update…"
        : "Downloading update…"
    : props.outdated && release === null
      ? "This app needs a newer version of T3 Code on this machine."
      : release === null
        ? null
        : release.targetVersion === null
          ? "You are up to date."
          : `Version ${release.targetVersion} is available.`;

  return (
    <GroupedSection title="T3 Code">
      <TextBlock
        title={version === null ? "Update required" : `Version ${version}`}
        lines={[
          managedPolicy === undefined ? undefined : `Managed by ${managedPolicy.organization}`,
          updatesDenial,
          updatesDenial === undefined ? status : undefined,
          notice,
          capabilities?.serverSelfUpdate === "desktop-managed"
            ? "The desktop app on this machine closes and relaunches to update."
            : undefined,
        ]}
      />
      {supportUrl === undefined ? null : (
        <ActionRow
          icon="questionmark.bubble"
          title={`Get help from ${managedPolicy?.organization ?? ""}`}
          onPress={() => openUrl(supportUrl)}
        />
      )}
      {error !== null || state.status === "failed" ? (
        <TextBlock
          lines={[error ?? (state.status === "failed" ? serverUpdateFailureText(state) : null)]}
          tone="danger"
        />
      ) : null}
      {updatesDenial !== undefined ? null : (
        <ActionRow
          icon="arrow.clockwise"
          title="Check for updates"
          busyTitle="Checking…"
          busy={busy === "check"}
          disabled={running || (!props.connected && !props.outdated)}
          onPress={() => void runCheck()}
        />
      )}
      {release?.targetVersion != null && canUpdate && updatesDenial === undefined ? (
        <ConfirmRow
          icon="arrow.up.circle"
          title={state.status === "failed" ? "Retry update" : `Update to ${release.targetVersion}`}
          confirmTitle="Tap again to update and restart. Running threads may be interrupted."
          disabled={busy !== null || running}
          onConfirm={() => void runUpdate(release.targetVersion!, release.fromVersion)}
        />
      ) : null}
    </GroupedSection>
  );
}

function canUpdateProvider(provider: ServerProvider) {
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  return (
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate &&
    provider.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    provider.updateState?.status !== "running" &&
    provider.updateState?.status !== "queued"
  );
}

const PROVIDER_UPDATE_LABELS = {
  idle: undefined,
  queued: "Update queued",
  running: "Update running",
  succeeded: "Update succeeded",
  failed: "Update failed",
  unchanged: "Update unchanged",
} as const;

/** Each enabled provider's version, with refresh and in-place updates. */
export function ProvidersSection(props: { readonly environmentId: EnvironmentId }) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const canManage = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (config === null) return null;
  const providerBusy = config.providers.some(
    (provider) =>
      provider.updateState?.status === "running" || provider.updateState?.status === "queued",
  );
  const run = async (key: string, action: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (pending !== null) return;
    setPending(key);
    setError(null);
    const result = await action();
    setPending(null);
    setError(failureText(result));
  };

  return (
    <GroupedSection title="Providers">
      <ActionRow
        icon="arrow.clockwise"
        title="Refresh providers"
        busyTitle="Refreshing…"
        busy={pending === "refresh"}
        disabled={!canRead || providerBusy}
        onPress={() =>
          void run("refresh", () =>
            runAtomCommand(appAtomRegistry, serverEnvironment.refreshProviders, {
              environmentId: props.environmentId,
              input: { refreshModels: true, reloadSecrets: true },
            }),
          )
        }
      />
      {config.providers
        .filter((provider) => provider.enabled)
        .map((provider) => {
          const name = provider.displayName ?? provider.driver;
          const installed = provider.installed
            ? (provider.version ?? "Version unknown")
            : "Not installed";
          const latest = provider.versionAdvisory?.latestVersion;
          const update = provider.updateState;
          return (
            <View key={provider.instanceId}>
              <TextBlock
                title={name}
                lines={[
                  latest == null ? installed : `${installed} · Latest ${latest}`,
                  update === undefined || update.status === "idle"
                    ? undefined
                    : (update.message ?? PROVIDER_UPDATE_LABELS[update.status]),
                  provider.compatibilityAdvisory?.message,
                  provider.unavailableReason ?? provider.message,
                  provider.versionAdvisory?.status === "behind_latest" &&
                  !provider.versionAdvisory.canUpdate
                    ? "Update this provider on the environment's machine."
                    : undefined,
                ]}
              />
              {canUpdateProvider(provider) ? (
                <ActionRow
                  icon="arrow.up.circle"
                  title={`Update ${name}`}
                  busy={pending === provider.instanceId}
                  disabled={!canManage || providerBusy}
                  onPress={() =>
                    void run(provider.instanceId, () =>
                      runAtomCommand(appAtomRegistry, serverEnvironment.updateProvider, {
                        environmentId: props.environmentId,
                        input: { provider: provider.driver, instanceId: provider.instanceId },
                      }),
                    )
                  }
                />
              ) : null}
            </View>
          );
        })}
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </GroupedSection>
  );
}
