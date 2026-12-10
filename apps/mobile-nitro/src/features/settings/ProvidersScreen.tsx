import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  ProviderDriverKind,
  type EnvironmentId,
  type ProviderAuthResponse,
  type ProviderAuthState,
  type ServerProvider,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";

import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, confirmAlert, prompt, showAlert } from "../../ui/uikit.ts";
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts.tsx";
import { CLAUDE_DRIVER } from "./claudeAccounts.ts";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

const MAX_VERSION_LENGTH = 64;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u;
const MANAGED_HARNESS_DRIVER_SET: ReadonlySet<string> = new Set([
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("antigravity"),
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("fx"),
]);
const EMPTY_AUTH_ATOM = Atom.make(AsyncResult.initial<ProviderAuthState, never>(false));

function isManagedHarnessDriver(driver: ProviderDriverKind | string): boolean {
  return MANAGED_HARNESS_DRIVER_SET.has(driver);
}

export function ProvidersScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  return (
    <SettingsPage>
      {targets.length === 0 ? <Note>{m(msg("Select a connected environment."))}</Note> : null}
      {targets.map((target) => (
        <EnvironmentProviders
          key={target.environmentId}
          target={target}
          providers={(providersByEnvironment.get(target.environmentId) ?? []).filter((provider) =>
            isManagedDriverAllowed(target.serverConfig.managedPolicy, provider.driver),
          )}
        />
      ))}
    </SettingsPage>
  );
}

function canManageProvider(provider: ServerProvider) {
  return Boolean(
    provider.setup?.canAuthenticate ||
    provider.setup?.canInstall ||
    (provider.driver === "acpRegistry" && provider.installed),
  );
}

function EnvironmentProviders(props: {
  readonly target: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const m = useMessages();
  const canManage = useEnvironmentScope(props.target.environmentId, AuthProvidersManageScope);
  const accounts = props.providers.filter(canManageProvider);
  // Claude on an older server has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts = props.providers.filter(
    (provider) => provider.driver === CLAUDE_DRIVER && !canManageProvider(provider),
  );
  const canAddClaude = isManagedDriverAllowed(
    props.target.serverConfig.managedPolicy,
    CLAUDE_DRIVER,
  );
  if (!canManage) {
    return (
      <GroupedSection title={props.target.label}>
        <TextBlock
          title={m(msg("Limited permissions"))}
          lines={[
            m(
              msg`This session can view ${{ environment: props.target.label }}'s providers but can't change their settings.`,
            ),
          ]}
        />
      </GroupedSection>
    );
  }
  return (
    <GroupedSection title={props.target.label}>
      {accounts.map((provider) => (
        <ProviderAccount
          key={provider.instanceId}
          environment={props.target}
          environmentId={props.target.environmentId}
          environmentLabel={props.target.label}
          provider={provider}
        />
      ))}
      {accounts.length === 0 ? (
        <TextBlock
          lines={[m(msg("Configure a provider with in-app sign-in in web or desktop Settings."))]}
        />
      ) : null}
      {claudeAccounts.map((provider) => (
        <ClaudeAccount key={provider.instanceId} environment={props.target} provider={provider} />
      ))}
      {canAddClaude ? <AddClaudeAccount key="add-claude" environment={props.target} /> : null}
    </GroupedSection>
  );
}

function ProviderAccount(props: {
  readonly environment: SettingsTarget;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
}) {
  const { environment, environmentId, provider } = props;
  const m = useMessages();
  const theme = useTheme();
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const hasInAppAuth =
    provider.setup?.canAuthenticate !== false || provider.driver === "acpRegistry";
  const authResult = useAtomValue(
    hasInAppAuth ? serverEnvironment.providerAuthState(target) : EMPTY_AUTH_ATOM,
  );
  const state = AsyncResult.getOrElse(authResult, () => null);
  const authError =
    hasInAppAuth && authResult._tag === "Failure"
      ? m(msg("Could not read the sign-in state."))
      : null;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [consented, setConsented] = useState<string | null>(null);
  const [values, setValues] = useState<{
    readonly id: string;
    readonly fields: Record<string, string>;
  }>({ id: "", fields: {} });
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const fields = values.id === draftId ? values.fields : {};
  const setField = (name: string, value: string) =>
    setValues({ id: draftId, fields: { ...fields, [name]: value } });

  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const discovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    authError === null &&
    state?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    ((provider.setup?.canAuthenticate === false && !provider.setup?.canInstall) ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const canSignOut =
    !active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate) === true;
  const disabled = pending || authError !== null || discovering || state === null;
  const url: string | null =
    (interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl) ?? null;
  const needsConsent =
    interaction?.type === "browser" && interaction.requiresConsent && consented !== interaction.id;
  const showCallback =
    url !== null &&
    (interaction?.type === "browser" ? interaction.acceptsCallback === true : !interaction);

  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (pending) return false;
    setPending(true);
    setError(null);
    const result = await command();
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : m(msg("Could not update provider sign-in.")),
      );
    }
    return false;
  };
  const send = (response: ProviderAuthResponse) => {
    const flowId = state?.flowId;
    if (!flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      runAtomCommand(appAtomRegistry, serverEnvironment.respondProviderAuth, {
        environmentId,
        input: { instanceId, flowId, interactionId: interaction.id, response },
      }),
    );
  };
  const start = (methodId?: string) =>
    void run(() =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.startProviderAuth,
        methodId === undefined ? target : { environmentId, input: { instanceId, methodId } },
      ),
    );

  const status =
    active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message
      : !provider.enabled
        ? m(msg("Turned off"))
        : signedIn
          ? m(msg("Signed in"))
          : discovering
            ? m(msg("Discovering sign-in methods…"))
            : needsExternalSetup
              ? m(msg("No in-app sign-in advertised. Follow the provider's docs to finish setup."))
              : !provider.installed
                ? m(msg("Not installed"))
                : !hasInAppAuth
                  ? m(msg("Installed"))
                  : m(msg("Not signed in"));
  const methods = state?.methods ?? [];
  const name = provider.displayName ?? provider.driver;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const signOut = async () => {
    const choice = await showAlert(
      m(msg("Sign out?")),
      m(
        msg`Running threads sharing this sign-in on ${{ environment: props.environmentLabel }} will stop. Thread history is kept.`,
      ),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        { title: m(msg("Sign out")), style: "destructive" },
      ],
    );
    if (choice !== 1) return;
    void run(() => runAtomCommand(appAtomRegistry, serverEnvironment.logoutProviderAuth, target));
  };

  return (
    <View>
      <ProviderAccountSummary key={email} name={name} status={status} email={email} />
      {needsExternalSetup && provider.setup?.documentationUrl ? (
        <View layout={{ marginLeft: 18, marginRight: 18, marginBottom: 10 }}>
          <OpenLink url={provider.setup.documentationUrl} label={m(msg("Docs"))} />
        </View>
      ) : null}
      {interaction?.type === "deviceCode" ? (
        <TextBlock
          lines={[m(msg`Enter code ${{ code: interaction.userCode }} on the sign-in page.`)]}
        />
      ) : null}
      {url !== null && !needsConsent ? (
        <>
          <View layout={{ marginLeft: 18, marginRight: 18, marginBottom: 10 }}>
            <OpenLink url={url} label={m(msg("Open sign-in page"))} />
          </View>
        </>
      ) : null}
      {needsConsent ? (
        <ActionRow
          icon="globe"
          title={m(msg("Allow and show the sign-in link"))}
          disabled={disabled}
          onPress={() => {
            const id = interaction.id;
            void send({ type: "browser", action: "accept" }).then((sent) => {
              if (sent) setConsented(id);
            });
          }}
        />
      ) : null}
      {interaction?.type === "terminal" ? (
        <>
          <TextBlock lines={[interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")]} />
          <FieldRow
            key={`${draftId}:input`}
            placeholder={m(msg("Terminal response"))}
            defaultValue=""
            onChange={(text) => setField("input", text)}
          />
          <ActionRow
            icon="arrow.up"
            title={m(msg("Send response"))}
            disabled={disabled}
            onPress={() =>
              void send({ type: "terminal", data: `${fields.input ?? ""}\r` }).then((sent) => {
                if (sent) setValues({ id: "", fields: {} });
              })
            }
          />
        </>
      ) : null}
      {interaction?.type === "credentials" ? (
        <>
          {interaction.fields.map((entry) => (
            <FieldRow
              key={`${draftId}:${entry.name}`}
              placeholder={entry.label}
              defaultValue=""
              onChange={(text) => setField(entry.name, text)}
            />
          ))}
          <ActionRow
            icon="person.crop.circle"
            title={m(msg("Connect"))}
            disabled={disabled}
            onPress={() =>
              void send({ type: "credentials", values: fields }).then((sent) => {
                if (sent) setValues({ id: "", fields: {} });
              })
            }
          />
        </>
      ) : null}
      {showCallback ? (
        <>
          <FieldRow
            key={`${draftId}:callback`}
            placeholder={m(msg("Final localhost URL"))}
            defaultValue=""
            onChange={(text) => setField("callback", text)}
          />
          <ActionRow
            icon="arrow.right"
            title={m(msg("Continue"))}
            disabled={disabled || !fields.callback?.trim()}
            onPress={() => {
              const flowId = state?.flowId;
              const callbackUrl = fields.callback;
              if (!flowId || callbackUrl === undefined) return;
              void run(() =>
                runAtomCommand(appAtomRegistry, serverEnvironment.completeProviderAuth, {
                  environmentId,
                  input: { instanceId, flowId, callbackUrl },
                }),
              );
            }}
          />
        </>
      ) : null}
      {active && state.flowId ? (
        <ActionRow
          icon="xmark.circle"
          title={m(msg`Cancel ${{ provider: name }} sign-in`)}
          disabled={pending}
          onPress={() => {
            const flowId = state.flowId!;
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.cancelProviderAuth, {
                environmentId,
                input: { instanceId, flowId },
              }),
            );
          }}
        />
      ) : null}
      {canSignIn && methods.length > 1 ? (
        methods.map((method) => (
          <ActionRow
            key={method.id}
            icon="person.crop.circle"
            title={
              signedIn
                ? m(msg`Change account: ${{ method: method.name }}`)
                : m(msg`Sign in with ${{ method: method.name }}`)
            }
            disabled={disabled}
            onPress={() => start(method.id)}
          />
        ))
      ) : canSignIn ? (
        <ActionRow
          icon="person.crop.circle"
          title={signedIn ? m(msg("Change account")) : m(msg("Sign in"))}
          busy={pending}
          disabled={disabled}
          onPress={() => start()}
        />
      ) : null}
      {canSignOut ? (
        <GroupedRow
          icon="rectangle.portrait.and.arrow.right"
          title={m(msg("Sign out"))}
          tint={theme.danger}
          disabled={disabled}
          onPress={() => void signOut()}
        />
      ) : null}
      {error !== null || authError !== null ? (
        <TextBlock lines={[error ?? authError]} tone="danger" />
      ) : null}
      {isManagedHarnessDriver(provider.driver) ? (
        <ManagedHarnessInlineSection environment={environment} provider={provider} />
      ) : null}
    </View>
  );
}

function ManagedHarnessInlineSection(props: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const { environment, provider } = props;
  const m = useMessages();
  const theme = useTheme();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const driver = provider.driver;
  const label = provider.displayName ?? provider.driver;
  const target = { environmentId, input: { instanceId } };
  const installResult = useAtomValue(serverEnvironment.providerInstallState(target));
  const installation = AsyncResult.getOrElse(installResult, () => null);
  const isUnavailable = installResult._tag === "Failure" && installation === null;
  const canStartInstall = useAtomValue(
    serverEnvironment.startProviderInstall.permissionAtom(environmentId),
  );
  const canCancelInstall = useAtomValue(
    serverEnvironment.cancelProviderInstall.permissionAtom(environmentId),
  );
  const canRemoveInstall = useAtomValue(
    serverEnvironment.removeProviderInstallation.permissionAtom(environmentId),
  );

  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pinnedVersion = environment.serverConfig.settings.managedHarnessVersions[driver] ?? null;
  const supportsVersionPinning =
    installation !== null && installation.supportsVersionPinning !== false;
  const isVendorOnlyRoute =
    installation !== null &&
    installation.supportsVersionPinning === false &&
    driver !== "antigravity" &&
    !installation.canRemove &&
    installation.source !== "managed";
  const isActive =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const installedVersion =
    isVendorOnlyRoute && !provider.installed
      ? null
      : (installation?.installedVersion ?? provider.version ?? null);
  const latestVersion = installation?.latestVersion ?? null;
  const effectivePin = supportsVersionPinning ? pinnedVersion : null;
  const updateAvailable =
    effectivePin === null &&
    (typeof installation?.updateAvailable === "boolean"
      ? installation.updateAvailable
      : installation?.source !== "local" &&
        installedVersion !== null &&
        latestVersion !== null &&
        parseSemver(latestVersion) !== null &&
        parseSemver(installedVersion) !== null &&
        compareSemverVersions(latestVersion, installedVersion) > 0);
  const pinMismatch =
    supportsVersionPinning &&
    effectivePin !== null &&
    installedVersion !== null &&
    installedVersion !== effectivePin;
  const canInstall = provider.setup?.canInstall === true;
  const canMutate = canInstall && !isUnavailable && canStartInstall;
  const canPin = supportsVersionPinning && canMutate && !pending && !isActive;

  const versionChoices = [
    ...new Set(
      [
        ...(installation?.availableVersions ?? []),
        installedVersion,
        latestVersion,
        effectivePin,
      ].filter((value): value is string => Boolean(value)),
    ),
  ];

  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await command();
    setPending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : m(msg("Managed harness operation failed.")),
      );
    }
  };

  const writePin = (version: string | null) => {
    const patch: ServerSettingsPatch = {
      managedHarnessVersions: { [driver]: version },
    };
    void run(() =>
      runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
        environmentId,
        input: { patch },
      }),
    );
  };

  const pickVersion = async () => {
    if (!canPin) return;
    const options = [
      { title: m(msg("Latest (auto-update)")), selected: effectivePin === null },
      ...versionChoices.map((version) => ({
        title: `v${version}`,
        selected: effectivePin === version,
      })),
      { title: m(msg("Pin specific version…")), selected: false },
    ];
    const index = await chooseOption(m(msg`${{ harness: label }} version`), options);
    if (index < 0) return;
    if (index === 0) {
      writePin(null);
      return;
    }
    if (index === options.length - 1) {
      const entered = await prompt({
        title: m(msg`Pin ${{ harness: label }} version`),
        initialValue: effectivePin ?? installedVersion ?? latestVersion ?? "",
        confirmText: m(msg("Pin")),
      });
      if (entered === undefined) return;
      const trimmed = entered.trim().replace(/^v/u, "");
      if (trimmed.length > MAX_VERSION_LENGTH || !SEMVER_PATTERN.test(trimmed)) {
        setError(m(msg("Enter a valid semantic version such as 1.2.3.")));
        return;
      }
      writePin(trimmed);
      return;
    }
    const chosen = versionChoices[index - 1];
    if (chosen) writePin(chosen);
  };

  const removeRuntime = async () => {
    const confirmed = await confirmAlert({
      title: m(msg("Remove runtime?")),
      message: m(
        msg`Remove the downloaded ${{ name: label }} runtime from ${{ environment: environment.label }}? Sign-in and thread history are kept.`,
      ),
      confirmTitle: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    void run(() =>
      runAtomCommand(appAtomRegistry, serverEnvironment.removeProviderInstallation, target),
    );
  };

  const statusLine =
    installation?.phase === "downloading"
      ? installation.totalBytes !== null && installation.totalBytes > 0
        ? m(
            msg`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB of ${{ total: (installation.totalBytes / 1_000_000).toFixed(1) }} MB`,
          )
        : m(
            msg`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB`,
          )
      : installation?.phase === "extracting"
        ? m(msg("Extracting…"))
        : installation?.phase === "verifying"
          ? m(msg("Verifying…"))
          : isUnavailable
            ? m(msg("Not registered on this server"))
            : installation === null
              ? m(msg("Checking…"))
              : installedVersion
                ? isVendorOnlyRoute
                  ? `v${installedVersion}`
                  : updateAvailable && latestVersion
                    ? m(
                        msg`v${{ version: installedVersion }} · Update v${{ latest: latestVersion }}`,
                      )
                    : effectivePin
                      ? m(msg`v${{ version: installedVersion }} · Pinned v${{ pin: effectivePin }}`)
                      : m(msg`v${{ version: installedVersion }} · Auto`)
                : effectivePin
                  ? m(msg`Not installed · Pinned v${{ pin: effectivePin }}`)
                  : m(msg("Not installed"));

  const actionTitle =
    installedVersion === null
      ? m(msg("Install"))
      : updateAvailable || pinMismatch
        ? m(msg("Update"))
        : m(msg("Reinstall"));

  return (
    <View>
      <TextBlock title={m(msg("Managed runtime"))} lines={[statusLine]} />
      {supportsVersionPinning ? (
        <GroupedRow
          icon="tag"
          title={m(msg("Version"))}
          detail={effectivePin ? `v${effectivePin}` : m(msg("Latest"))}
          chevron={canPin}
          disabled={!canPin}
          onPress={() => void pickVersion()}
        />
      ) : null}
      {isActive && installation?.operationId ? (
        <ActionRow
          icon="xmark.circle"
          title={m(msg("Cancel"))}
          busy={pending}
          disabled={pending || !canCancelInstall}
          onPress={() => {
            const operationId = installation.operationId;
            if (!operationId) return;
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.cancelProviderInstall, {
                environmentId,
                input: { instanceId, operationId },
              }),
            );
          }}
        />
      ) : installation === null || (isVendorOnlyRoute && installedVersion !== null) ? null : (
        <ActionRow
          icon="arrow.down.circle"
          title={actionTitle}
          busy={pending || isActive}
          disabled={pending || !canMutate}
          onPress={() =>
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.startProviderInstall, {
                environmentId,
                input: {
                  instanceId,
                  ...(effectivePin ? { version: effectivePin } : {}),
                },
              }),
            )
          }
        />
      )}
      {installation?.canRemove && !isActive && canRemoveInstall ? (
        <GroupedRow
          icon="trash"
          title={m(msg("Remove downloaded runtime"))}
          tint={theme.danger}
          disabled={pending}
          onPress={() => void removeRuntime()}
        />
      ) : null}
      {installation?.phase === "failed" && installation.message ? (
        <TextBlock lines={[installation.message]} tone="danger" />
      ) : null}
      {error !== null ? <TextBlock lines={[error]} tone="danger" /> : null}
    </View>
  );
}

/** apps/mobile's ProviderAccountSummary: the account email stays masked until tapped. */
function ProviderAccountSummary(props: {
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
}) {
  const theme = useTheme();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <View layout={{ gap: 4, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
      <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="core-text">
        {props.name}
      </Text>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0} lineHeight={19}>
        {props.email
          ? `${props.status} · ${revealed ? props.email : "••••••@••••••"}`
          : (props.status ?? "")}
      </Text>
    </View>
  );
  if (!props.email) return content;
  return <Pressable onPress={() => setRevealed((value) => !value)}>{content}</Pressable>;
}
