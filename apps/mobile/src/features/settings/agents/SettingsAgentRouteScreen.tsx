import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { usageAccessReadsLabel } from "@t3tools/client-runtime/state/usage-access";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../../components/ProviderIcon";
import * as Dialog from "../../../components/ui/Dialog";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { canUpdateEnvironmentProvider } from "../environment-maintenance";
import { usageProviderKind } from "../../usage/usageProviders";
import type { SettingsTarget } from "../settings-environment-filter";
import {
  agentControls,
  agentEnabled,
  agentName,
  agentRows,
  agentSignInCommand,
  agentStatus,
  agentUpdateCheck,
  agentVersion,
  isSameSavedAgent,
  planAgentRemoval,
  planAgentToggle,
  planAgentUsageAccess,
  type AgentRow,
} from "./agent-list";
import { readSavedAgents, useAgentCommand, useAgentServer } from "./agent-hooks";

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false } as const;

export function SettingsAgentRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}>) {
  const { environmentId, instanceId } = route.params;
  return (
    <AgentPage
      key={`${environmentId}:${instanceId}`}
      environmentId={environmentId}
      instanceId={instanceId}
    />
  );
}

function AgentPage(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environment, canManage, providers } = useAgentServer(props.environmentId);
  const row = environment
    ? agentRows({
        providerInstances: environment.serverConfig.settings.providerInstances,
        providers,
      }).find((candidate) => candidate.instanceId === props.instanceId)
    : undefined;
  return (
    <SettingsScreen title={row ? agentName(row) : gt`Agent`}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Connect this server to manage its agents.</T>
          </Text>
        ) : !row ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>This agent is no longer on this server.</T>
          </Text>
        ) : (
          <AgentSections
            environment={environment}
            row={row}
            providers={providers}
            canManage={canManage}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function AgentSections({
  environment,
  row,
  providers,
  canManage,
}: {
  readonly environment: SettingsTarget;
  readonly row: AgentRow;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const environmentId = environment.environmentId;
  const server = environment.label;
  const provider = row.provider;
  const name = agentName(row);
  const status = agentStatus(row, messages);
  const version = agentVersion(provider);
  const enabled = agentEnabled(row);
  const controls = agentControls(row, environment.serverConfig.managedPolicy);
  const command = useAgentCommand();
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, COMMAND_OPTIONS);
  const uninstall = useAtomCommand(
    serverEnvironment.uninstallAcpRegistryManagedBinary,
    COMMAND_OPTIONS,
  );
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, COMMAND_OPTIONS);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, COMMAND_OPTIONS);
  const checkProviderUpdate = useAtomCommand(
    serverEnvironment.checkProviderUpdate,
    COMMAND_OPTIONS,
  );
  const [asked, setAsked] = useState<boolean | null>(null);
  const [askedUsageAccess, setAskedUsageAccess] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = command.pending !== null;
  const readsUsage = usageProviderKind(row.driver) !== null;
  const usageAccessAllowed = row.instance?.usageAccess === "allowed";
  const driverLabel = providerClients.get(row.driver)?.label ?? String(row.driver);
  const updating =
    provider?.updateState?.status === "running" || provider?.updateState?.status === "queued";
  const recommendedVersion = provider?.compatibilityAdvisory?.recommendedVersion;
  const canInstallRecommended =
    provider !== undefined &&
    Boolean(provider.compatibilityAdvisory?.message) &&
    Boolean(recommendedVersion) &&
    provider.versionAdvisory?.canInstallVersion === true &&
    !updating;
  const canUpdate = provider !== undefined && enabled && canUpdateEnvironmentProvider(provider);
  // Looked up on the user's word, whatever the server's update-checks setting.
  const canCheck = enabled && !canUpdate && !updating && agentUpdateCheck(provider).offered;
  // An agent the server updates itself runs another version than its release's (Invincible-Agent).
  const releaseVersion =
    provider !== undefined && enabled && provider.installed
      ? provider.versionAdvisory?.releaseVersion
      : undefined;
  // Missing, and the server can't fetch it itself: it is installed on the server by hand. The server doesn't probe an
  // agent that is turned off, so one reads as not installed then.
  // Pi, Muse Code, Kiro and fx sign in only by a command on the server's own machine.
  const signInCommand =
    provider !== undefined &&
    enabled &&
    provider.installed &&
    provider.auth.status !== "authenticated"
      ? agentSignInCommand(
          row.driver,
          row.instance?.config,
          environment.serverConfig.environment.platform.os,
        )
      : null;
  const canSignInOnProviders =
    provider !== undefined &&
    enabled &&
    provider.installed &&
    provider.auth.status !== "authenticated" &&
    provider.setup?.canAuthenticate === true &&
    signInCommand === null;
  const installElsewhere =
    provider !== undefined && enabled && !provider.installed && !provider.setup?.canInstall;

  function toggle(value: boolean) {
    setAsked(value);
    const saved =
      readSavedAgents(environmentId) ?? environment.serverConfig.settings.providerInstances;
    void command
      .run("toggle", () =>
        mutate({
          environmentId,
          input: { patch: {}, providerInstanceMutation: planAgentToggle(row, saved, value) },
        }),
      )
      .then(() => setAsked(null));
  }

  function toggleUsageAccess(value: boolean) {
    setAskedUsageAccess(value);
    const saved =
      readSavedAgents(environmentId) ?? environment.serverConfig.settings.providerInstances;
    void command
      .run("usageAccess", () =>
        mutate({
          environmentId,
          input: {
            patch: {},
            providerInstanceMutation: planAgentUsageAccess(row, saved, value),
          },
        }),
      )
      .then(() => setAskedUsageAccess(null));
  }

  function update(targetVersion?: string) {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setNotice(null);
    void command.run(targetVersion ? "updateTo" : "update", () =>
      updateProvider({
        environmentId,
        input: {
          provider: row.driver,
          instanceId: row.instanceId,
          ...(targetVersion ? { targetVersion } : {}),
        },
      }),
    );
  }

  function checkAgain() {
    setNotice(null);
    void command.run(
      "refresh",
      () => refreshProviders({ environmentId, input: { instanceId: row.instanceId } }),
      () => setNotice(gt`Checked again.`),
    );
  }

  function checkForUpdates() {
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    setNotice(null);
    void command.run(
      "check",
      () =>
        checkProviderUpdate({
          environmentId,
          input: { provider: row.driver, instanceId: row.instanceId },
        }),
      ({ providers }) => {
        const checked = providers.find((each) => each.instanceId === row.instanceId);
        const found = agentUpdateCheck(checked);
        if (found.found === "current") setNotice(gt`Up to date.`);
        else if (found.found === "nothing")
          setNotice(gt`Couldn't find the newest version. Try again later.`);
      },
    );
  }

  function confirmRemoval() {
    const plan = planAgentRemoval(row);
    const reset = controls.removal === "reset";
    const turnsOff = reset && enabled && !agentEnabled({ driver: row.driver, instance: undefined });
    Dialog.alert(
      reset ? gt`Reset ${{ agent: name }}?` : gt`Remove ${{ agent: name }}?`,
      reset
        ? turnsOff
          ? gt`Its saved settings on ${{ server }}, including any custom binary path, go back to the defaults, and it is turned off. Thread history is kept.`
          : gt`Its saved settings on ${{ server }}, including any custom binary path, go back to the defaults. Thread history is kept.`
        : plan.uninstallAgentId
          ? gt`It leaves ${{ server }} with its saved settings. A program it downloaded is removed too unless another agent uses it or it was prepared moments ago; an npm or Python package it installed stays. Thread history is kept.`
          : gt`It leaves ${{ server }} with its saved settings, including any custom binary path. Thread history is kept.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: reset ? gt`Reset` : gt`Remove`,
          style: "destructive",
          onPress: () => {
            if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
            const saved =
              readSavedAgents(environmentId) ?? environment.serverConfig.settings.providerInstances;
            const current = Object.hasOwn(saved, row.instanceId)
              ? saved[row.instanceId]
              : undefined;
            // By id only while it is the agent named here; this page redraws from those settings.
            if (row.instance === undefined || !isSameSavedAgent(row.instance, current)) {
              Dialog.alert(
                gt`${{ agent: name }} has changed`,
                gt`It was changed or removed on ${{ server }} after you opened it, so nothing was sent. This page now shows it as saved; check it and try again.`,
              );
              return;
            }
            void command
              .run("remove", () =>
                mutate({
                  environmentId,
                  input: { patch: {}, providerInstanceMutation: plan.mutation },
                }),
              )
              .then(async (removed) => {
                if (!removed) return;
                const agentId = plan.uninstallAgentId;
                // `removed: false` (files another agent uses, a binary prepared moments ago, or an npm
                // or uv package, which uninstall never removes) is no failure: the confirmation said so.
                if (agentId) {
                  const cleaned = await uninstall({ environmentId, input: { agentId } });
                  if (cleaned._tag === "Failure") {
                    Dialog.alert(
                      gt`${{ agent: name }} was removed`,
                      gt`Its downloaded files could not be removed and are still on ${{ server }}. To remove them, add the agent again, then remove it.`,
                    );
                  }
                }
                // Back to the list unless the agent is still on it without its saved settings (a reset
                // default that stays listed): an agent that is gone leaves nothing to show here.
                const remaining = Object.fromEntries(
                  Object.entries(environment.serverConfig.settings.providerInstances).filter(
                    ([instanceId]) => instanceId !== row.instanceId,
                  ),
                );
                const stillListed = agentRows({ providerInstances: remaining, providers }).some(
                  (candidate) => candidate.instanceId === row.instanceId,
                );
                // Only from this page: Back while it ran already left it, and goBack would pop another.
                if (!stillListed && navigation.isFocused() && navigation.canGoBack()) {
                  navigation.goBack();
                }
              });
          },
        },
      ],
    );
  }

  const details = [
    provider?.unavailableReason ?? provider?.message,
    enabled ? provider?.compatibilityAdvisory?.message : null,
    provider?.updateState && provider.updateState.status !== "idle"
      ? (provider.updateState.message ??
        {
          queued: gt`Update queued`,
          running: gt`Updating…`,
          succeeded: gt`Updated`,
          failed: gt`Update failed`,
          unchanged: gt`Already up to date`,
        }[provider.updateState.status])
      : null,
  ].filter((line): line is string => Boolean(line));

  return (
    <>
      <SettingsSection title={server}>
        <View className="gap-1 p-4">
          <View className="flex-row items-center gap-2">
            <ProviderIcon provider={row.driver} iconUrl={provider?.iconUrl} size={20} />
            <Text
              className="min-w-0 flex-1 text-base font-t3-medium text-foreground"
              numberOfLines={1}
            >
              {name}
            </Text>
            {version ? (
              <Text className="font-mono text-xs text-foreground-muted" numberOfLines={1}>
                {version}
              </Text>
            ) : null}
          </View>
          <Text className="text-sm text-foreground" accessibilityLiveRegion="polite">
            {controls.lockedBy
              ? gt`${{ status: status.headline }} · Managed by ${{ organization: controls.lockedBy }}`
              : status.headline}
          </Text>
          <Text selectable className="font-mono text-xs text-foreground-muted" numberOfLines={1}>
            {`${driverLabel} · ${row.instanceId}`}
          </Text>
          {details.map((line) => (
            <Text key={line} selectable className="text-sm text-foreground-muted">
              {line}
            </Text>
          ))}
        </View>
        <View className="border-t border-border-subtle">
          <ListToggleRow
            label={gt`Enabled`}
            description={gt`Threads on ${{ server }} can use it.`}
            value={asked ?? enabled}
            disabled={busy || !canManage || !controls.canToggle}
            onValueChange={toggle}
          />
        </View>
        {readsUsage ? (
          <View className="border-t border-border-subtle">
            <ListToggleRow
              label={gt`Usage access`}
              description={usageAccessReadsLabel(row.driver, messages)}
              value={askedUsageAccess ?? usageAccessAllowed}
              disabled={busy || !canManage || controls.lockedBy !== undefined}
              onValueChange={toggleUsageAccess}
            />
          </View>
        ) : null}
      </SettingsSection>

      {canSignInOnProviders ? (
        <SettingsSection title={gt`Sign in`}>
          <ListActionRow
            icon="person.crop.circle"
            label={gt`Sign in on Providers`}
            description={gt`Open the sign-in control for ${{ agent: name }}.`}
            onPress={() => {
              if (navigation.canGoBack()) navigation.goBack();
              else navigation.navigate("SettingsProviderAccounts");
            }}
          />
        </SettingsSection>
      ) : null}

      {provider?.setup?.canInstall ? (
        <ManagedInstallSection
          environmentId={environmentId}
          row={row}
          provider={provider}
          server={server}
          disabled={!canManage}
        />
      ) : null}

      {signInCommand ? (
        <SettingsSection title={gt`Sign in`}>
          <Text selectable className="p-4 text-sm text-foreground-muted">
            {row.driver === "pi"
              ? gt`On ${{ server }}, run ${{ command: signInCommand }}, then type /login.`
              : gt`On ${{ server }}, run ${{ command: signInCommand }}.`}
          </Text>
          <View className="border-t border-border-subtle">
            <ListActionRow
              icon="doc.on.doc"
              label={gt`Copy the command`}
              onPress={() => {
                void Clipboard.setStringAsync(signInCommand).then(() => setNotice(gt`Copied.`));
              }}
            />
          </View>
        </SettingsSection>
      ) : null}

      {canUpdate || canCheck || canInstallRecommended || releaseVersion || installElsewhere ? (
        <SettingsSection
          title={gt`Version`}
          footer={
            canUpdate || canInstallRecommended || releaseVersion
              ? gt`On ${{ server }}, other ${{ kind: driverLabel }} agents can run the same installation, so a version installed here is theirs too.`
              : undefined
          }
        >
          {canUpdate && provider.versionAdvisory?.latestVersion ? (
            <ListActionRow
              icon="arrow.up.circle"
              label={gt`Update to ${{ version: provider.versionAdvisory.latestVersion }}`}
              description={gt`Running threads that use it may be interrupted.`}
              disabled={busy || !canManage || updating}
              loading={command.pending === "update" || updating}
              onPress={() => update()}
            />
          ) : null}
          {canCheck ? (
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Check for updates`}
              description={gt`Looks up the newest version on ${{ server }}.`}
              disabled={busy || !canManage}
              loading={command.pending === "check"}
              onPress={checkForUpdates}
            />
          ) : null}
          {canInstallRecommended && recommendedVersion ? (
            <View className={canUpdate || canCheck ? "border-t border-border-subtle" : undefined}>
              <ListActionRow
                icon="arrow.down.circle"
                label={gt`Install ${{ version: recommendedVersion }}`}
                description={gt`The version recommended for this app. Running threads that use it may be interrupted.`}
                disabled={busy || !canManage}
                onPress={() => update(recommendedVersion)}
              />
            </View>
          ) : null}
          {releaseVersion ? (
            <View
              className={
                canUpdate || canCheck || canInstallRecommended
                  ? "border-t border-border-subtle"
                  : undefined
              }
            >
              <ListActionRow
                icon="arrow.uturn.backward"
                label={gt`Back to the release's version`}
                description={gt`Version ${{ version: releaseVersion }}, the one this server's release installs. Threads running now keep the version they started on.`}
                disabled={busy || !canManage || updating}
                loading={command.pending === "updateTo"}
                onPress={() => update(releaseVersion)}
              />
            </View>
          ) : null}
          {installElsewhere ? (
            <>
              <Text className="p-4 text-sm text-foreground-muted">
                <T>
                  This agent is not installed on the server. Install it there, then check again.
                </T>
              </Text>
              {provider?.setup?.documentationUrl ? (
                <View className="border-t border-border-subtle">
                  <ListActionRow
                    icon="globe"
                    label={gt`Setup instructions`}
                    onPress={() => {
                      const url = provider.setup?.documentationUrl;
                      if (url) void tryOpenExternalUrl(url);
                    }}
                  />
                </View>
              ) : null}
              <View className="border-t border-border-subtle">
                <ListActionRow
                  icon="arrow.clockwise"
                  label={gt`Check again`}
                  disabled={busy}
                  loading={command.pending === "refresh"}
                  onPress={checkAgain}
                />
              </View>
            </>
          ) : null}
        </SettingsSection>
      ) : null}

      {controls.removal && canManage ? (
        <SettingsSection>
          <ListActionRow
            icon="trash"
            tone="danger"
            label={controls.removal === "reset" ? gt`Reset to defaults` : gt`Remove agent`}
            disabled={busy}
            loading={command.pending === "remove"}
            onPress={confirmRemoval}
          />
        </SettingsSection>
      ) : null}

      {!canManage ? (
        <Text className="px-2 text-sm text-foreground-muted">
          <T>This connection can see the agents but can't change them.</T>
        </Text>
      ) : null}
      {command.error ? (
        <Text accessibilityRole="alert" selectable className="px-2 text-sm text-danger-foreground">
          {command.error}
        </Text>
      ) : null}
      {notice ? <Text className="px-2 text-sm text-foreground-muted">{notice}</Text> : null}
    </>
  );
}

/** A runtime the server downloads and keeps itself, such as Antigravity's. */
function ManagedInstallSection({
  environmentId,
  row,
  provider,
  server,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly row: AgentRow;
  readonly provider: ServerProvider;
  readonly server: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const target = { environmentId, input: { instanceId: row.instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerInstallState(target));
  const start = useAtomCommand(serverEnvironment.startProviderInstall, COMMAND_OPTIONS);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderInstall, COMMAND_OPTIONS);
  const remove = useAtomCommand(serverEnvironment.removeProviderInstallation, COMMAND_OPTIONS);
  const command = useAgentCommand();
  // One downloaded runtime serves every agent of this kind on the server that has no binary of its own.
  const driverLabel = providerClients.get(row.driver)?.label ?? String(row.driver);
  const installation = query.data;
  const active =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);
  const status =
    installation === null
      ? gt`Checking the runtime…`
      : installation.phase === "downloading"
        ? installation.totalBytes === null
          ? gt`Downloading ${{ downloaded: megabytes(installation.downloadedBytes) }} MB…`
          : gt`Downloading ${{ downloaded: megabytes(installation.downloadedBytes) }} MB of ${{ total: megabytes(installation.totalBytes) }} MB…`
        : installation.phase === "extracting"
          ? gt`Extracting…`
          : installation.phase === "verifying"
            ? gt`Checking the download…`
            : provider.installed || installation.installedVersion
              ? installation.installedVersion
                ? gt`Installed ${{ version: installation.installedVersion }}`
                : gt`Installed`
              : gt`Not installed`;
  const installLabel = installation?.installedVersion
    ? installation.version && installation.version !== installation.installedVersion
      ? gt`Update to ${{ version: installation.version }}`
      : gt`Reinstall`
    : installation?.phase === "failed" || installation?.phase === "cancelled"
      ? gt`Retry installation`
      : gt`Install`;
  const actionsDisabled = disabled || command.pending !== null || query.error !== null;
  return (
    <SettingsSection title={gt`Runtime`}>
      <View className="gap-1 p-4">
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`On ${{ server }}, one runtime serves every ${{ kind: driverLabel }} agent that uses it, so installing, updating or cancelling here does it for all of them.`}
        </Text>
        <Text accessibilityLiveRegion="polite" className="text-sm text-foreground tabular-nums">
          {status}
        </Text>
        {!active && installation?.message && installation.message !== status ? (
          <Text selectable className="text-sm text-foreground-muted">
            {installation.message}
          </Text>
        ) : null}
      </View>
      {active && installation?.operationId ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="xmark"
            label={gt`Cancel installation`}
            disabled={actionsDisabled}
            onPress={() => {
              const operationId = installation.operationId;
              if (!operationId) return;
              Dialog.alert(
                gt`Stop the installation?`,
                gt`It stops installing the runtime on ${{ server }} for every ${{ kind: driverLabel }} agent there that uses it, not only this one.`,
                [
                  { text: gt`Keep installing`, style: "cancel" },
                  {
                    text: gt`Stop installation`,
                    style: "destructive",
                    onPress: () =>
                      void command.run("cancel", () =>
                        cancel({
                          environmentId,
                          input: { instanceId: row.instanceId, operationId },
                        }),
                      ),
                  },
                ],
              );
            }}
          />
        </View>
      ) : !active ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="arrow.down.circle"
            label={installLabel}
            disabled={actionsDisabled}
            loading={command.pending === "install"}
            onPress={() => {
              if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
              void command.run("install", () => start(target));
            }}
          />
        </View>
      ) : null}
      {installation?.canRemove && !active ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt`Remove downloaded runtime`}
            disabled={actionsDisabled}
            loading={command.pending === "removeRuntime"}
            onPress={() =>
              Dialog.alert(
                gt`Remove the downloaded runtime?`,
                gt`It is removed from ${{ server }} for every ${{ kind: driverLabel }} agent there that uses it, not only this one. Sign-in and thread history are kept.`,
                [
                  { text: gt`Cancel`, style: "cancel" },
                  {
                    text: gt`Remove`,
                    style: "destructive",
                    onPress: () => void command.run("removeRuntime", () => remove(target)),
                  },
                ],
              )
            }
          />
        </View>
      ) : null}
      {command.error || query.error ? (
        <Text
          accessibilityRole="alert"
          selectable
          className="px-4 pb-3 text-sm text-danger-foreground"
        >
          {command.error ?? query.error}
        </Text>
      ) : null}
    </SettingsSection>
  );
}
