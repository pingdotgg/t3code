import { useAuth, useClerk, useUser } from "@clerk/expo";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { formatClerkAccountLabel, readClerkAuthMethodLabel } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AppState, Pressable, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentShellReadiness } from "../../state/shell";
import { availableCloudEnvironmentPresentation } from "../cloud/cloudEnvironmentPresentation";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import { ConnectionStatusDot } from "./ConnectionStatusDot";
import { type RelayEnvironmentView, useConnectionController } from "./useConnectionController";
import { useRetryEnvironment } from "./useRetryEnvironment";

const WATCH_INTERVAL_MS = 5_000;
const WATCH_MAX_TICKS = 12;

export interface T3ConnectComputerPickerProps {
  readonly onAdvanced: () => void;
  readonly onSelectionStart?: () => void;
  readonly onSelectedLive?: (environmentId: EnvironmentId) => void;
  readonly variant?: "landing" | "embedded";
  readonly active?: boolean;
}

export function T3ConnectComputerPicker(props: T3ConnectComputerPickerProps) {
  if (!hasCloudPublicConfig()) return null;
  return <ConfiguredT3ConnectComputerPicker {...props} />;
}

function ConfiguredT3ConnectComputerPicker({
  onAdvanced,
  onSelectionStart,
  onSelectedLive,
  variant = "landing",
  active = true,
}: T3ConnectComputerPickerProps) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const screenFocused = useIsFocused();
  const { isLoaded, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const clerk = useClerk();
  const controller = useConnectionController();

  const [selectedSetup, setSelectedSetup] = useState<{
    readonly entry: RelayEnvironmentView;
    readonly fallbackLabel: string;
    readonly error: string | null;
  } | null>(null);
  const setupAttemptRef = useRef(0);
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const [watchExhaustedKey, setWatchExhaustedKey] = useState<string | null>(null);
  const [hasManuallyChecked, setHasManuallyChecked] = useState(false);
  const [isManualRefreshing, setIsManualRefreshing] = useState(false);
  const [isSwitchingAccount, setIsSwitchingAccount] = useState(false);
  const [trackedUserId, setTrackedUserId] = useState<string | null | undefined>(userId);

  if (trackedUserId !== userId) {
    setTrackedUserId(userId);
    setSelectedSetup(null);
    setHasManuallyChecked(false);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to React Native AppState so backgrounding stops discovery polling
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      setAppActive(nextState === "active");
    });
    return () => subscription.remove();
  }, []);

  const shouldWatch =
    active &&
    screenFocused &&
    appActive &&
    isLoaded &&
    isSignedIn === true &&
    !controller.relayDiscovery.isOffline &&
    selectedSetup === null;
  const watchKey = `${userId ?? ""}:${shouldWatch ? "on" : "off"}`;
  const isWatching = shouldWatch && watchExhaustedKey !== watchKey;

  const runRegistrationCheck = useEffectEvent(async () => {
    await controller.checkRelayRegistrations();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls relay registrations while this setup view is visible (every 5s for up to 1 minute, one request at a time)
  useEffect(() => {
    if (!shouldWatch) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ticks = 0;

    const tick = async () => {
      if (cancelled) return;
      await runRegistrationCheck();
      if (cancelled) return;
      ticks += 1;
      if (ticks >= WATCH_MAX_TICKS) {
        setWatchExhaustedKey(watchKey);
        return;
      }
      timer = setTimeout(() => void tick(), WATCH_INTERVAL_MS);
    };

    timer = setTimeout(() => void tick(), WATCH_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [shouldWatch, watchKey]);

  const openSignIn = () => {
    navigation.navigate("SettingsAuth", { returnTo: "connect" });
  };

  const handleSwitchAccount = () => {
    if (isSwitchingAccount) return;
    Dialog.confirm({
      title: gt`Switch account?`,
      message: gt`This signs you out and removes this account’s T3 Connect connections from this phone.`,
      confirmText: gt`Sign out and continue`,
      destructive: true,
      onConfirm: () => {
        setIsSwitchingAccount(true);
        void clerk
          .signOut()
          .then(() => {
            openSignIn();
          })
          .finally(() => {
            setIsSwitchingAccount(false);
          });
      },
    });
  };

  const handleManualCheck = () => {
    if (isManualRefreshing) return;
    setHasManuallyChecked(true);
    setIsManualRefreshing(true);
    void controller.refreshRelayEnvironments().finally(() => {
      setIsManualRefreshing(false);
    });
  };

  const runComputerSetup = async (entry: RelayEnvironmentView, label: string) => {
    const attemptId = ++setupAttemptRef.current;
    const environmentId = entry.environment.environmentId;
    setSelectedSetup({ entry, fallbackLabel: label, error: null });

    const existing = controller.connectedEnvironments.find(
      (saved) => saved.environmentId === environmentId,
    );
    const hasRelayRoute = controller.relayManagedIds.has(environmentId);

    const recordFailure = (cause: {
      readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
    }) => {
      const message =
        errorDisplayMessage(squashAtomCommandFailure(cause), m) ??
        gt`Check that ${{ environment: label }} is awake and T3 Code is running.`;
      setSelectedSetup((current) =>
        current?.entry.environment.environmentId === environmentId
          ? { ...current, error: message }
          : current,
      );
    };

    if (existing && !existing.isEnabled) {
      const enableResult = await controller.setEnvironmentEnabled(environmentId, true);
      if (setupAttemptRef.current !== attemptId) return;
      if (enableResult?._tag === "Failure" && !isAtomCommandInterrupted(enableResult)) {
        recordFailure(enableResult);
        return;
      }
    }

    if (existing && hasRelayRoute) {
      return;
    }

    const registerResult = await controller.connectRelayEnvironment(entry.environment);
    if (setupAttemptRef.current !== attemptId) return;
    if (registerResult?._tag === "Failure" && !isAtomCommandInterrupted(registerResult)) {
      recordFailure(registerResult);
    }
  };

  const handleOpenComputer = (entry: RelayEnvironmentView) => {
    const label =
      controller.relayEnvironmentLabels.get(entry.environment.environmentId) ??
      entry.environment.label;
    onSelectionStart?.();
    void runComputerSetup(entry, label);
  };

  if (!isLoaded) {
    return (
      <View collapsable={false} className="items-center gap-3 py-8">
        <AppActivityIndicator colorClassName="accent-icon-muted" />
      </View>
    );
  }

  if (!isSignedIn) {
    return (
      <View
        collapsable={false}
        className={cn("w-full gap-5", variant === "landing" ? "items-center" : "")}
      >
        <View
          collapsable={false}
          className={cn("gap-2", variant === "landing" ? "items-center px-2" : "px-1")}
        >
          <Text
            textRole="title"
            className={cn("font-t3-bold text-foreground", variant === "landing" && "text-center")}
          >
            <T>Connect your computer</T>
          </Text>
          <Text
            textRole="body"
            className={cn(
              "leading-normal text-foreground-muted",
              variant === "landing" && "text-center",
            )}
          >
            <T>Sign in with the T3 account you use on your computer.</T>
          </Text>
        </View>

        <View collapsable={false} className="w-full gap-2.5">
          <Button
            tone="primary"
            fullWidth
            label={gt`Sign in to ${{ product: "T3 Connect" }}`}
            onPress={openSignIn}
          />
          <Button
            tone="text"
            fullWidth
            label={gt`Advanced`}
            accessibilityHint={gt`Pair directly with a QR code or address`}
            onPress={onAdvanced}
          />
        </View>
      </View>
    );
  }

  const accountLabel = formatClerkAccountLabel(user) ?? gt`Signed in`;
  const authMethod = readClerkAuthMethodLabel(clerk, m);

  if (selectedSetup !== null) {
    const selectedEnvironmentId = selectedSetup.entry.environment.environmentId;
    const selectedLabel =
      controller.relayEnvironmentLabels.get(selectedEnvironmentId) ?? selectedSetup.fallbackLabel;
    const selectedSaved = controller.connectedEnvironments.find(
      (saved) => saved.environmentId === selectedEnvironmentId,
    );
    return (
      <SelectedComputerProgress
        environmentId={selectedEnvironmentId}
        fallbackLabel={selectedLabel}
        relayRegistered={controller.relayManagedIds.has(selectedEnvironmentId)}
        isEnabled={selectedSaved?.isEnabled ?? true}
        setupError={selectedSetup.error}
        onRetrySetup={() => {
          void runComputerSetup(selectedSetup.entry, selectedLabel);
        }}
        onBack={() => {
          setupAttemptRef.current += 1;
          setSelectedSetup(null);
        }}
        onLive={onSelectedLive}
      />
    );
  }

  const computers = controller.relayEnvironments;
  const isInitialLoading =
    computers.length === 0 &&
    !controller.relayDiscovery.error &&
    (!controller.relayDiscovery.isListed || controller.relayDiscovery.isRefreshing);
  const availableEntries = computers.filter((entry) => {
    const presentation = availableCloudEnvironmentPresentation(
      {
        isStatusPending: entry.availability === "checking",
        status: entry.status,
        statusError: entry.error,
        statusErrorTraceId: entry.traceId,
      },
      m,
    );
    return presentation.connectionState === "available" && entry.availability !== "checking";
  });
  const singlePrimaryId =
    computers.length === 1 && availableEntries.length === 1
      ? availableEntries[0]!.environment.environmentId
      : null;

  return (
    <View collapsable={false} className="w-full gap-4">
      <View collapsable={false} className="gap-1 px-1">
        <Text className="text-xs font-t3-bold uppercase text-foreground-muted">T3 Connect</Text>
        <Text textRole="title" className="font-t3-bold text-foreground">
          {computers.length === 0 && !isInitialLoading
            ? gt`No computers yet`
            : computers.length === 1
              ? gt`Your computer`
              : gt`Your computers`}
        </Text>
      </View>

      <AccountIdentityCard accountLabel={accountLabel} authMethod={authMethod} />

      {isInitialLoading ? (
        <View collapsable={false} className="items-center gap-3 rounded-[24px] bg-grouped-card p-6">
          <AppActivityIndicator colorClassName="accent-icon" />
          <Text className="text-center text-sm leading-normal text-foreground-muted">
            <T>Looking for your computers…</T>
          </Text>
        </View>
      ) : controller.relayDiscovery.error && computers.length === 0 ? (
        <View collapsable={false} className="gap-3 rounded-[24px] bg-grouped-card p-5">
          <Text className="text-base font-t3-bold text-foreground">
            {gt`Could not load ${{ product: "T3 Connect" }} computers`}
          </Text>
          <Text className="text-sm leading-normal text-foreground-muted">
            {controller.relayDiscovery.error}
          </Text>
          {controller.relayDiscovery.errorTraceId ? (
            <Button
              tone="secondary"
              size="compact"
              icon="doc.on.doc"
              label={gt`Copy trace ID`}
              onPress={() => {
                if (controller.relayDiscovery.errorTraceId) {
                  copyTextWithHaptic(controller.relayDiscovery.errorTraceId, {
                    target: "connection-trace-id",
                  });
                }
              }}
            />
          ) : null}
          <Button
            tone="primary"
            fullWidth
            loading={isManualRefreshing}
            label={gt`Try again`}
            onPress={handleManualCheck}
          />
        </View>
      ) : computers.length === 0 ? (
        <View collapsable={false} className="gap-3 rounded-[24px] bg-grouped-card p-5">
          <Text className="text-sm leading-normal text-foreground">
            <T>On your computer, press ⌘K or Ctrl+K and choose Connect your phone.</T>
          </Text>
          <Text className="text-sm leading-normal text-foreground-muted">
            {hasManuallyChecked
              ? gt`Checked just now. Still waiting for your computer on this account.`
              : isWatching
                ? gt`Check that the email matches. We’ll check again automatically while this screen is open.`
                : gt`Check that the email matches, then check again.`}
          </Text>
          <Button
            tone="secondary"
            fullWidth
            loading={isManualRefreshing}
            label={gt`Check again`}
            onPress={handleManualCheck}
          />
        </View>
      ) : (
        <View collapsable={false} className="gap-3">
          <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
            {computers.map((entry, index) => {
              const displayLabel =
                controller.relayEnvironmentLabels.get(entry.environment.environmentId) ??
                entry.environment.label;
              const isPrimary = entry.environment.environmentId === singlePrimaryId;
              return (
                <View key={entry.environment.environmentId} collapsable={false}>
                  {index > 0 ? <View className="ml-4 border-t border-border-subtle" /> : null}
                  <DiscoverableComputerRow
                    entry={entry}
                    label={displayLabel}
                    primary={isPrimary}
                    onOpen={() => handleOpenComputer(entry)}
                    onRefresh={handleManualCheck}
                  />
                </View>
              );
            })}
          </View>
          <Text className="px-2 text-xs leading-normal text-foreground-muted">
            {isWatching
              ? gt`Missing a computer? Choose “Connect your phone” on it. New computers appear automatically.`
              : gt`Missing a computer? Choose “Connect your phone” on it, then check again.`}
          </Text>
          {!isWatching ? (
            <Button
              tone="secondary"
              size="compact"
              fullWidth
              loading={isManualRefreshing}
              label={gt`Check again`}
              onPress={handleManualCheck}
            />
          ) : null}
        </View>
      )}

      <View
        collapsable={false}
        className="flex-row items-center justify-between gap-2 border-t border-border-subtle pt-2"
      >
        <Button
          tone="text"
          size="compact"
          disabled={isSwitchingAccount}
          label={gt`Switch account`}
          onPress={handleSwitchAccount}
        />
        <Button
          tone="text"
          size="compact"
          label={gt`Advanced`}
          accessibilityHint={gt`Pair directly with a QR code or address`}
          onPress={onAdvanced}
        />
      </View>
    </View>
  );
}

function AccountIdentityCard({
  accountLabel,
  authMethod,
}: {
  readonly accountLabel: string;
  readonly authMethod: string | null;
}) {
  const gt = useGT();
  const initial = accountLabel.trim().charAt(0).toUpperCase() || "T";
  return (
    <View
      collapsable={false}
      className="flex-row items-center gap-3 rounded-[20px] bg-grouped-card px-4 py-3"
    >
      <View className="h-9 w-9 items-center justify-center rounded-full bg-subtle-strong">
        <Text className="text-sm font-t3-bold text-foreground">{initial}</Text>
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-sm font-t3-bold text-foreground" numberOfLines={1}>
          {accountLabel}
        </Text>
        {authMethod ? (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {gt`Last used here · ${{ method: authMethod }}`}
          </Text>
        ) : (
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            <T>T3 Connect account</T>
          </Text>
        )}
      </View>
    </View>
  );
}

function DiscoverableComputerRow({
  entry,
  label,
  primary,
  onOpen,
  onRefresh,
}: {
  readonly entry: RelayEnvironmentView;
  readonly label: string;
  readonly primary: boolean;
  readonly onOpen: () => void;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const presentation = availableCloudEnvironmentPresentation(
    {
      isStatusPending: entry.availability === "checking",
      status: entry.status,
      statusError: entry.error,
      statusErrorTraceId: entry.traceId,
    },
    m,
  );
  const machine = resolveEnvironmentMachineKind(
    entry.status?.descriptor === undefined ? null : { environment: entry.status.descriptor },
  );
  const isChecking = entry.availability === "checking";
  const isUnsupported = presentation.connectionState === "unsupported";
  const isUnavailable = presentation.connectionState === "error";
  const canOpen = !isUnsupported && !isUnavailable;

  if (primary && canOpen && !isChecking) {
    return (
      <View collapsable={false} className="gap-3 p-4">
        <View className="flex-row items-center gap-2">
          <ConnectionStatusDot state="connected" pulse={false} size={7} />
          <EnvironmentMachineSymbol
            kind={machine}
            size={15}
            tintColorClassName="accent-foreground-muted"
          />
          <Text className="min-w-0 flex-1 text-base font-t3-bold text-foreground" numberOfLines={1}>
            {label}
          </Text>
        </View>
        <Button
          tone="primary"
          fullWidth
          label={gt`Open ${{ environment: label }}`}
          onPress={onOpen}
        />
      </View>
    );
  }

  if (canOpen) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Open ${{ environment: label }}`}
        onPress={onOpen}
        className="flex-row items-center gap-3 px-4 py-3.5 active:opacity-70"
      >
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-center gap-2">
            <ConnectionStatusDot
              state={isChecking ? "connecting" : "connected"}
              pulse={isChecking}
              size={7}
            />
            <EnvironmentMachineSymbol
              kind={machine}
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
            <Text
              className="min-w-0 flex-shrink text-base font-t3-bold leading-snug text-foreground"
              numberOfLines={1}
            >
              {label}
            </Text>
          </View>
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {isChecking ? gt`Checking availability…` : gt`Open ${{ environment: label }}`}
          </Text>
        </View>
        {isChecking ? (
          <AppActivityIndicator colorClassName="accent-icon-muted" size="small" />
        ) : (
          <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
        )}
      </Pressable>
    );
  }

  return (
    <View collapsable={false} className="gap-2.5 px-4 py-3.5">
      <View className="flex-row items-center gap-2">
        <ConnectionStatusDot state={presentation.connectionState} pulse={false} size={7} />
        <EnvironmentMachineSymbol
          kind={machine}
          size={14}
          tintColorClassName="accent-foreground-muted"
        />
        <Text
          className="min-w-0 flex-1 text-base font-t3-bold leading-snug text-foreground"
          numberOfLines={1}
        >
          {label}
        </Text>
      </View>
      <Text
        className={cn(
          "text-xs leading-normal",
          isUnsupported ? "text-foreground-muted" : "text-danger-foreground",
        )}
      >
        {presentation.statusText}
      </Text>
      {isUnsupported ? (
        <Text className="text-xs leading-normal text-foreground-muted">
          <T>Update T3 Code on that computer, then check again.</T>
        </Text>
      ) : (
        <Button tone="secondary" size="compact" label={gt`Check again`} onPress={onRefresh} />
      )}
    </View>
  );
}

function SelectedComputerProgress({
  environmentId,
  fallbackLabel,
  relayRegistered,
  isEnabled,
  setupError,
  onRetrySetup,
  onBack,
  onLive,
}: {
  readonly environmentId: EnvironmentId;
  readonly fallbackLabel: string;
  readonly relayRegistered: boolean;
  readonly isEnabled: boolean;
  readonly setupError: string | null;
  readonly onRetrySetup: () => void;
  readonly onBack: () => void;
  readonly onLive?: ((environmentId: EnvironmentId) => void) | undefined;
}) {
  const gt = useGT();
  const retryEnvironment = useRetryEnvironment();
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const catalogState = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const { diagnosis } = useConnectionDiagnosis(environmentId, presentation);
  const shell = useEnvironmentShellReadiness(environmentId);
  const label = presentation?.entry.target.label ?? fallbackLabel;
  const phase = presentation?.connection.phase ?? "connecting";
  const awaitingApproval = presentation?.connection.awaitingApproval === true;
  const verificationCode =
    catalogState.lastFailure?._tag === "ConnectionTransientError"
      ? catalogState.lastFailure.verificationCode
      : undefined;
  const liveReportedRef = useRef(false);

  const isLive =
    setupError === null &&
    relayRegistered &&
    isEnabled &&
    phase === "connected" &&
    shell.status === "live";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies the opener once the selected host finishes loading its live workspace
  useEffect(() => {
    if (isLive && onLive && !liveReportedRef.current) {
      liveReportedRef.current = true;
      onLive(environmentId);
    }
  }, [environmentId, isLive, onLive]);

  const handleRetry = () => {
    if (setupError !== null || !relayRegistered || !isEnabled) {
      onRetrySetup();
      return;
    }
    void retryEnvironment(environmentId);
  };

  if (setupError !== null) {
    return (
      <View collapsable={false} className="w-full gap-4 rounded-[24px] bg-grouped-card p-5">
        <View className="gap-1">
          <Text className="text-base font-t3-bold text-foreground">
            {gt`Could not connect to ${{ environment: label }}`}
          </Text>
          <Text className="text-sm leading-normal text-foreground-muted">{setupError}</Text>
        </View>
        <View className="gap-2">
          <Button tone="primary" fullWidth label={gt`Try again`} onPress={handleRetry} />
          <Button tone="secondary" fullWidth label={gt`Choose another computer`} onPress={onBack} />
        </View>
      </View>
    );
  }

  if (awaitingApproval) {
    return (
      <ApprovalWaitingCard label={label} verificationCode={verificationCode} onBack={onBack} />
    );
  }

  const isFailed = phase === "error" || phase === "offline" || phase === "unsupported";
  if (isFailed) {
    return (
      <View collapsable={false} className="w-full gap-4 rounded-[24px] bg-grouped-card p-5">
        <View className="gap-1">
          <Text className="text-base font-t3-bold text-foreground">
            {phase === "unsupported"
              ? gt`Update T3 Code on ${{ environment: label }}`
              : gt`Could not connect to ${{ environment: label }}`}
          </Text>
          <Text className="text-sm leading-normal text-foreground-muted">
            {diagnosis?.headline ??
              presentation?.connection.error ??
              gt`Check that ${{ environment: label }} is awake and T3 Code is running.`}
          </Text>
        </View>
        <View className="gap-2">
          {phase !== "unsupported" ? (
            <Button tone="primary" fullWidth label={gt`Try again`} onPress={handleRetry} />
          ) : null}
          <Button tone="secondary" fullWidth label={gt`Choose another computer`} onPress={onBack} />
        </View>
      </View>
    );
  }

  return (
    <View
      collapsable={false}
      className="w-full items-center gap-4 rounded-[24px] bg-grouped-card p-6"
    >
      <AppActivityIndicator colorClassName="accent-icon" />
      <View className="items-center gap-1">
        <Text className="text-center text-base font-t3-bold text-foreground">
          {phase === "connected"
            ? gt`Loading threads from ${{ environment: label }}…`
            : gt`Connecting to ${{ environment: label }}…`}
        </Text>
        <Text className="text-center text-sm leading-normal text-foreground-muted">
          <T>Keep your computer awake with T3 Code running.</T>
        </Text>
      </View>
      <Button tone="text" size="compact" label={gt`Choose another computer`} onPress={onBack} />
    </View>
  );
}

export function ApprovalWaitingCard({
  label,
  verificationCode,
  onBack,
  backLabel,
}: {
  readonly label: string;
  readonly verificationCode: string | undefined;
  readonly onBack?: () => void;
  readonly backLabel?: string;
}) {
  const gt = useGT();
  return (
    <View collapsable={false} className="w-full gap-4 rounded-[24px] bg-grouped-card p-5">
      <View className="gap-1">
        <Text className="text-base font-t3-bold text-foreground">
          {gt`Check ${{ environment: label }}`}
        </Text>
        <Text className="text-sm leading-normal text-foreground-muted">
          <T>Ask an approved device to review this request. Compare the codes first.</T>
        </Text>
      </View>
      {verificationCode ? (
        <View
          collapsable={false}
          className="items-center rounded-[16px] border border-border-subtle bg-subtle py-4"
        >
          <Text
            selectable
            className="font-mono text-2xl font-t3-bold tracking-widest text-foreground"
          >
            {verificationCode}
          </Text>
        </View>
      ) : null}
      <View className="flex-row items-center justify-center gap-2">
        <AppActivityIndicator colorClassName="accent-icon-muted" size="small" />
        <Text className="text-xs text-foreground-muted">
          <T>Waiting for approval</T>
        </Text>
      </View>
      {onBack ? (
        <Button
          tone="secondary"
          fullWidth
          label={backLabel ?? gt`Choose another computer`}
          onPress={onBack}
        />
      ) : null}
    </View>
  );
}
