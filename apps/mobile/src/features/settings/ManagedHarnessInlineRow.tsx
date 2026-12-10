import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  ProviderDriverKind,
  type ServerProvider,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { T, useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { TextInput, useWindowDimensions, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { m } from "../../i18n/messages";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";

const MAX_VERSION_LENGTH = 64;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u;

const MANAGED_HARNESS_DRIVER_SET: ReadonlySet<string> = new Set([
  ProviderDriverKind.make("codex"),
  ProviderDriverKind.make("antigravity"),
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("fx"),
]);

export function isManagedHarnessDriver(driver: ProviderDriverKind | string): boolean {
  return MANAGED_HARNESS_DRIVER_SET.has(driver);
}

export function ManagedHarnessInlineRow({
  environment,
  provider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const driver = provider.driver;
  const label = provider.displayName ?? provider.driver;
  const pinnedVersion = environment.serverConfig.settings.managedHarnessVersions[driver] ?? null;

  const target = { environmentId, input: { instanceId } };
  const installQuery = useEnvironmentQuery(serverEnvironment.providerInstallState(target));
  const installation = installQuery.data;

  const commandOptions = { reportFailure: false, reportDefect: false };
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, commandOptions);
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const removeInstall = useAtomCommand(
    serverEnvironment.removeProviderInstallation,
    commandOptions,
  );
  const canStartInstall = useAtomValue(
    serverEnvironment.startProviderInstall.permissionAtom(environmentId),
  );
  const canCancelInstall = useAtomValue(
    serverEnvironment.cancelProviderInstall.permissionAtom(environmentId),
  );
  const canRemoveInstall = useAtomValue(
    serverEnvironment.removeProviderInstallation.permissionAtom(environmentId),
  );

  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [editingCustomPin, setEditingCustomPin] = useState(false);
  const [customVersionInput, setCustomVersionInput] = useState(pinnedVersion ?? "");

  const isUnavailable = installQuery.error !== null && installation === null;
  const isActive =
    installation?.phase === "downloading" ||
    installation?.phase === "extracting" ||
    installation?.phase === "verifying";
  const supportsVersionPinning =
    installation !== null && installation.supportsVersionPinning !== false;
  const isVendorOnlyRoute =
    installation !== null &&
    installation.supportsVersionPinning === false &&
    driver !== "antigravity" &&
    !installation.canRemove &&
    installation.source !== "managed";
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

  async function runCommand<A, E>(request: () => Promise<AtomCommandResult<A, E>>) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    let result: AtomCommandResult<A, E> | null = null;
    let thrown: unknown = null;
    try {
      result = await request();
    } catch (cause) {
      thrown = cause;
    }
    if (thrown !== null) {
      setError(
        thrown instanceof Error
          ? (errorDisplayMessage(thrown, m) ?? thrown.message)
          : gt`Managed harness operation failed.`,
      );
    } else if (result && result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Managed harness operation failed.`,
      );
    }
    pendingRef.current = false;
    setPending(false);
  }

  function writePin(version: string | null) {
    const patch: ServerSettingsPatch = {
      managedHarnessVersions: { [driver]: version },
    };
    void runCommand(() => updateSettings({ environmentId, input: { patch } }));
  }

  const versionMenuActions: MenuAction[] = [
    {
      id: "latest",
      title: gt`Latest (auto-update)`,
      state: effectivePin === null ? "on" : "off",
    },
    ...versionChoices.map((version) => ({
      id: `pin:${version}`,
      title: `v${version}`,
      state: effectivePin === version ? ("on" as const) : ("off" as const),
    })),
    {
      id: "custom",
      title: gt`Pin specific version…`,
    },
  ];

  function handleVersionAction(id: string) {
    if (id === "latest") {
      setEditingCustomPin(false);
      writePin(null);
      return;
    }
    if (id === "custom") {
      setCustomVersionInput(effectivePin ?? installedVersion ?? latestVersion ?? "");
      setEditingCustomPin(true);
      return;
    }
    if (id.startsWith("pin:")) {
      setEditingCustomPin(false);
      writePin(id.slice("pin:".length));
    }
  }

  function commitCustomPin() {
    const trimmed = customVersionInput.trim().replace(/^v/u, "");
    if (trimmed.length > MAX_VERSION_LENGTH || !SEMVER_PATTERN.test(trimmed)) {
      setError(gt`Enter a valid semantic version such as 1.2.3.`);
      return;
    }
    setError(null);
    setEditingCustomPin(false);
    writePin(trimmed);
  }

  function confirmRemoveRuntime() {
    Dialog.alert(
      gt`Remove runtime?`,
      gt`Remove the downloaded ${{ name: label }} runtime from ${{ environment: environment.label }}? Sign-in and thread history are kept.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => void runCommand(() => removeInstall(target)),
        },
      ],
    );
  }

  const statusLine =
    installation?.phase === "downloading"
      ? installation.totalBytes !== null && installation.totalBytes > 0
        ? gt`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB of ${{ total: (installation.totalBytes / 1_000_000).toFixed(1) }} MB`
        : gt`Downloading ${{ downloaded: (installation.downloadedBytes / 1_000_000).toFixed(1) }} MB`
      : installation?.phase === "extracting"
        ? gt`Extracting…`
        : installation?.phase === "verifying"
          ? gt`Verifying…`
          : isUnavailable
            ? gt`Not registered on this server`
            : installation === null
              ? gt`Checking…`
              : installedVersion
                ? isVendorOnlyRoute
                  ? `v${installedVersion}`
                  : updateAvailable && latestVersion
                    ? gt`v${{ version: installedVersion }} · Update v${{ latest: latestVersion }}`
                    : effectivePin
                      ? gt`v${{ version: installedVersion }} · Pinned v${{ pin: effectivePin }}`
                      : gt`v${{ version: installedVersion }} · Auto`
                : effectivePin
                  ? gt`Not installed · Pinned v${{ pin: effectivePin }}`
                  : gt`Not installed`;

  const actionLabel =
    installedVersion === null
      ? gt`Install`
      : updateAvailable || pinMismatch
        ? gt`Update`
        : gt`Reinstall`;

  return (
    <View className="gap-2 border-t border-border-subtle/60 px-4 py-2.5">
      <View className={stacked ? "gap-2.5" : "flex-row items-center justify-between gap-2"}>
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="footnote" className="text-foreground">
            <T>Managed runtime</T>
          </Text>
          <Text textRole="caption" className="text-foreground-muted">
            {statusLine}
          </Text>
          {installation?.phase === "failed" && installation.message ? (
            <Text textRole="caption" className="text-danger-foreground">
              {installation.message}
            </Text>
          ) : null}
          {error ? (
            <Text textRole="caption" className="text-danger-foreground">
              {error}
            </Text>
          ) : null}
        </View>
        <View className="flex-row flex-wrap items-center gap-1.5">
          {pending || isActive ? <AppActivityIndicator /> : null}
          {supportsVersionPinning ? (
            canPin ? (
              <Menu
                title={gt`${{ harness: label }} version`}
                actions={versionMenuActions}
                onPressAction={({ nativeEvent }) => handleVersionAction(nativeEvent.event)}
              >
                <ControlPill
                  variant="pill"
                  label={effectivePin ? `v${effectivePin}` : gt`Version`}
                  accessibilityLabel={gt`Choose ${{ harness: label }} version policy`}
                />
              </Menu>
            ) : (
              <ControlPill
                variant="pill"
                label={effectivePin ? `v${effectivePin}` : gt`Version`}
                disabled
                accessibilityLabel={gt`Choose ${{ harness: label }} version policy`}
              />
            )
          ) : null}
          {installation?.canRemove && !isActive && canRemoveInstall ? (
            <ControlPill
              icon="trash"
              variant="danger"
              accessibilityLabel={gt`Remove downloaded runtime`}
              disabled={pending}
              onPress={confirmRemoveRuntime}
            />
          ) : null}
          {isActive && installation?.operationId ? (
            <ControlPill
              variant="pill"
              label={gt`Cancel`}
              disabled={pending || !canCancelInstall}
              onPress={() => {
                const operationId = installation.operationId;
                if (!operationId) return;
                void runCommand(() =>
                  cancelInstall({ environmentId, input: { instanceId, operationId } }),
                );
              }}
            />
          ) : installation === null || (isVendorOnlyRoute && installedVersion !== null) ? null : (
            <ControlPill
              variant={updateAvailable || pinMismatch ? "primary" : "pill"}
              label={actionLabel}
              disabled={pending || !canMutate}
              onPress={() =>
                void runCommand(() =>
                  startInstall({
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
        </View>
      </View>
      {supportsVersionPinning && editingCustomPin ? (
        <View className="flex-row items-center gap-2">
          <TextInput
            accessibilityLabel={gt`Pin ${{ harness: label }} version`}
            className="flex-1 rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
            placeholderTextColorClassName="accent-foreground-muted"
            placeholder={gt`e.g. 1.2.3`}
            autoCapitalize="none"
            autoCorrect={false}
            editable={canPin}
            value={customVersionInput}
            onChangeText={setCustomVersionInput}
          />
          <ControlPill
            variant="primary"
            label={gt`Pin`}
            disabled={!canPin}
            onPress={commitCustomPin}
          />
          <ControlPill
            variant="pill"
            label={gt`Cancel`}
            onPress={() => {
              setEditingCustomPin(false);
              setError(null);
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
