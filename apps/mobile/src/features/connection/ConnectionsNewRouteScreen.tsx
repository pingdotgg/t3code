import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  browseNearbyPairingHosts,
  mobilePairingAddress,
  type MobileMigrationBundleEntry,
  parseMobileMigrationQrPayload,
  requestTailscalePairing,
  tailscalePairingOrigin,
} from "@t3tools/client-runtime/mobile-pairing";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useMessages, T, useGT } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { ListRow } from "../../components/ui/ListRow";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAuth } from "@clerk/expo";
import { requireOptionalNativeModule } from "expo";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import * as Network from "expo-network";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Linking, Platform, Pressable, StyleSheet, View } from "react-native";
import Svg, { Defs, RadialGradient, Rect, Stop } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { isAppActive, useAppForeground } from "../../lib/appState";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { AppText as Text, AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";
import { FrostedCutout } from "../../components/ui/FrostedCutout";
import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";
import { connectPairingUrl, reachesEnvironment } from "../../connection/onboarding";
import { appAtomRegistry } from "../../state/atom-registry";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { SymbolView } from "../../components/ui/AppSymbol";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { CloudEnvironmentRows } from "./CloudEnvironmentRows";
import {
  autoConnectReport,
  devAutoConnectAttemptAtom,
  pairingLinksAllowed,
} from "./devAutoConnect";
import { linkedEnvironmentPrefillAtom } from "./linkedEnvironmentPrefill";
import { splitEnvironmentSections } from "./environmentSections";
import { leaveSettingsPage } from "../settings/settings-navigation";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { openAccount } from "../layout/account-presentation";

type ConnectionsNewRouteParams = {
  readonly mode?: string;
  readonly pairingUrl?: string;
  readonly autoConnect?: string;
  readonly routeFor?: EnvironmentId;
  /** A linked machine this app chose to pair with; its details come from app state, never the link. */
  readonly linked?: string;
};

export function ConnectionsNewRouteScreen({
  route,
}: StaticScreenProps<ConnectionsNewRouteParams | undefined>) {
  const params = route.params ?? {};
  // Store builds ignore the prefill so a link can never supply an attacker-chosen host and token.
  const routePairingUrl = pairingLinksAllowed() ? (params.pairingUrl?.trim() ?? "") : "";
  const known = useAtomValue(linkedEnvironmentPrefillAtom);
  const linked = known !== null && known.environmentId === params.linked ? known : null;
  const Form = hasCloudPublicConfig() && params.mode !== "direct" ? CloudPairingForm : PairingForm;
  // A new prefill link replaces whatever the form held.
  return (
    <Form
      key={`${routePairingUrl}:${linked?.environmentId ?? ""}`}
      routePairingUrl={routePairingUrl}
      routeFor={params.routeFor ?? linked?.environmentId}
      linked={linked}
    />
  );
}

type PairingFormProps = {
  readonly routePairingUrl: string;
  readonly routeFor: EnvironmentId | undefined;
  readonly linked: { readonly label: string; readonly host: string | null } | null;
};

function CloudPairingForm(props: PairingFormProps) {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  return (
    <PairingForm
      {...props}
      account={isSignedIn ? "signed-in" : isLoaded ? "signed-out" : "loading"}
    />
  );
}

function PairingForm({
  routePairingUrl,
  routeFor,
  linked,
  account,
}: PairingFormProps & { readonly account?: "loading" | "signed-in" | "signed-out" }) {
  const m = useMessages();
  const gt = useGT();
  const { connectionPairingUrl, onChangeConnectionPairingUrl, onConnectPress } =
    useRemoteConnections();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [initialPairing] = useState(() => parsePairingUrl(routePairingUrl || connectionPairingUrl));
  const [hostInput, setHostInput] = useState(linked?.host ?? initialPairing.host);
  const [codeInput, setCodeInput] = useState(initialPairing.code);
  const [tailscaleChoice, setTailscaleChoice] = useState<boolean | null>(null);
  const [confirmedOrigin, setConfirmedOrigin] = useState<string | null>(null);
  const address = mobilePairingAddress(hostInput);
  const tailscale = tailscaleChoice ?? address?.suggestTailscale ?? false;
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [migrationBatch, setMigrationBatch] = useState<{
    readonly running: boolean;
    readonly items: ReadonlyArray<{
      readonly label: string;
      readonly pairingUrl: string;
      readonly status: "pending" | "pairing" | "paired" | "failed";
      readonly error?: string;
    }>;
  } | null>(null);
  // The user's own edit or submit dismisses the dev auto-connect report.
  const [ownAttempt, setOwnAttempt] = useState(false);
  const autoConnect = autoConnectReport(
    useAtomValue(devAutoConnectAttemptAtom),
    routePairingUrl,
    ownAttempt,
  );
  const connecting = isSubmitting || autoConnect.connecting;
  const pairingConnectionError = submitError ?? autoConnect.error;
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const screenFocused = useIsFocused();
  const foreground = useAppForeground();
  const mountedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records unmount so a pairing that settles after this form is gone does not update or navigate
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [scannerLocked, setScannerLocked] = useState(false);
  const addsRoute = routeFor !== undefined && linked === null;
  const showSignIn = !addsRoute && (account === "signed-out" || account === "loading");
  const signInFirst = showSignIn && !routeFor && !routePairingUrl && !tailscale;
  // Wait for a tap when sign-in comes first, and park the camera after a good scan.
  const [scannerPaused, setScannerPaused] = useState(signInFirst);
  const cameraActive = cameraPermission?.granted === true && screenFocused && !scannerPaused;
  const accountOrigin =
    tailscale && screenFocused && foreground && !cameraActive && !codeInput.trim()
      ? tailscalePairingOrigin(hostInput)
      : null;

  const headerIconColor = useUniwindTheme()["--color-icon"];

  const connectDisabled =
    connecting || hostInput.trim().length === 0 || (tailscale && !codeInput.trim());

  const clearError = () => {
    setSubmitError(null);
    setOwnAttempt(true);
  };

  const runMigrationBatch = async (entries: ReadonlyArray<MobileMigrationBundleEntry>) => {
    setScannerPaused(true);
    setScannerLocked(false);
    clearError();
    setMigrationBatch({
      running: true,
      items: entries.map((entry) => ({
        label: entry.label,
        pairingUrl: entry.pairingUrl,
        status: "pending",
      })),
    });
    let okCount = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || !mountedRef.current) return;
      setMigrationBatch((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item, idx) =>
                idx === i ? { ...item, status: "pairing" } : item,
              ),
            }
          : prev,
      );
      const outcome = await onConnectPress(entry.pairingUrl);
      if (!mountedRef.current) return;
      if (outcome.ok) okCount += 1;
      setMigrationBatch((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item, idx) =>
                idx === i
                  ? {
                      ...item,
                      status: outcome.ok ? "paired" : "failed",
                      ...(outcome.error ? { error: outcome.error } : {}),
                    }
                  : item,
              ),
            }
          : prev,
      );
    }
    if (!mountedRef.current) return;
    setMigrationBatch((prev) => (prev ? { ...prev, running: false } : prev));
    void Haptics.notificationAsync(
      okCount === entries.length
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Warning,
    );
  };

  // A pasted pairing link fills both fields, whichever one it lands in.
  const fillFromPairingLink = (value: string): boolean => {
    const pairing = parsePairingUrl(value);
    if (!pairing.code) return false;
    setHostInput(pairing.host);
    setCodeInput(pairing.code);
    setTailscaleChoice((choice) => (choice === true ? true : null));
    setScannerPaused(true);
    return true;
  };

  const handleHostChange = (value: string) => {
    setConfirmedOrigin(null);
    const bundle = parseMobileMigrationQrPayload(value);
    if (bundle && routeFor === undefined) {
      void runMigrationBatch(bundle.entries);
      return;
    }
    if (!fillFromPairingLink(value)) {
      setHostInput(value);
      if (tailscalePairingOrigin(value)) setScannerPaused(true);
    }
    clearError();
  };

  const handleCodeChange = (value: string) => {
    setConfirmedOrigin(null);
    if (!fillFromPairingLink(value)) setCodeInput(value);
    clearError();
  };

  const handleScanPress = async () => {
    const permission = await requestCameraPermission();
    if (permission.granted) {
      setScannerPaused(false);
      return;
    }
    if (permission.canAskAgain) return;
    Dialog.alert(
      gt`Camera access needed`,
      gt`Camera access was denied for this app. Open Settings to enable it.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
  };

  const handleQrScan = ({ data }: { readonly data: string }) => {
    if (scannerLocked) {
      return;
    }

    setScannerLocked(true);

    try {
      if (routeFor === undefined) {
        const bundle = parseMobileMigrationQrPayload(data);
        if (bundle) {
          void runMigrationBatch(bundle.entries);
          return;
        }
      }
      const pairingUrl = extractPairingUrlFromQrPayload(data);
      const { host, code } = parsePairingUrl(pairingUrl);
      setConfirmedOrigin(null);
      setHostInput(host);
      setCodeInput(code);
      setTailscaleChoice((choice) => (choice === true ? true : null));
      clearError();
      onChangeConnectionPairingUrl(pairingUrl);
      setScannerPaused(true);
      setScannerLocked(false);
    } catch (error) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Dialog.alert(
        gt`Invalid QR code`,
        error instanceof Error
          ? (errorDisplayMessage(error, m) ?? error.message)
          : gt`Scanned QR code was not recognized.`,
      );
      setTimeout(() => {
        setScannerLocked(false);
      }, 600);
    }
  };

  const finishPairing = (ok: boolean) => {
    if (!navigation.isFocused()) return;
    void Haptics.notificationAsync(
      ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
    );
    if (ok) {
      // Replacing with Home would nest it inside any sheet below; return to the opener.
      if (!navigation.canGoBack()) {
        navigation.dispatch(StackActions.replace("Home"));
      } else {
        // Added from the Settings list, the new environment shows on Environments.
        leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsEnvironments");
      }
    }
  };

  const handleSubmit = async () => {
    const pairingUrl = buildPairingUrl(hostInput, codeInput);
    setOwnAttempt(true);
    setSubmitError(null);
    setIsSubmitting(true);
    onChangeConnectionPairingUrl(pairingUrl);
    const outcome = await onConnectPress(pairingUrl, routeFor);
    if (!mountedRef.current) return;
    setIsSubmitting(false);
    setSubmitError(outcome.error);
    finishPairing(outcome.ok);
  };

  const signIn = showSignIn ? (
    <View className="gap-2">
      <Button
        fullWidth
        tone="primary"
        label={gt`Sign in to ${{ product: "T3 Connect" }}`}
        disabled={account === "loading"}
        onPress={openAccount}
      />
      <Text className="px-2 text-center text-sm leading-normal text-foreground-muted">
        {gt`Connect to all your computers automatically.`}
      </Text>
    </View>
  ) : null;

  return (
    <SettingsScreen
      title={
        linked
          ? gt`Connect to ${{ environment: linked.label }}`
          : addsRoute
            ? gt`Add route`
            : gt`Add environment`
      }
      actions={[
        {
          accessibilityLabel: connecting
            ? gt({ context: "connection status" })`Connecting`
            : addsRoute
              ? gt`Add route`
              : gt`Add environment`,
          loading: connecting,
          icon: "checkmark",
          tintColor: headerIconColor,
          disabled: connectDisabled,
          onPress: () => {
            void handleSubmit();
          },
        },
      ]}
    >
      <ScrollView
        nestedScrollEnabled
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: signInFirst ? 16 : 4,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <View collapsable={false} className="gap-6.5">
          {migrationBatch ? (
            <View
              collapsable={false}
              className="gap-3 rounded-[26px] border border-border-subtle bg-grouped-card p-4"
            >
              <Text className="text-base font-t3-semibold text-foreground">
                {migrationBatch.running
                  ? gt`Pairing AK Code devices…`
                  : gt`Device migration complete`}
              </Text>
              <View collapsable={false} className="gap-2">
                {migrationBatch.items.map((item) => (
                  <View
                    key={item.pairingUrl}
                    collapsable={false}
                    className="flex-row items-center justify-between gap-2"
                  >
                    <View collapsable={false} className="min-w-0 flex-1">
                      <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
                        {item.label}
                      </Text>
                      {item.error ? (
                        <Text className="text-xs text-danger-foreground" numberOfLines={2}>
                          {item.error}
                        </Text>
                      ) : null}
                    </View>
                    <Text className="text-xs text-foreground-muted">
                      {item.status === "paired"
                        ? gt`Paired`
                        : item.status === "pairing"
                          ? gt`Pairing…`
                          : item.status === "failed"
                            ? gt`Failed`
                            : gt`Waiting`}
                    </Text>
                  </View>
                ))}
              </View>
              {!migrationBatch.running ? (
                <View collapsable={false} className="flex-row gap-2 pt-1">
                  {migrationBatch.items.some((item) => item.status === "failed") ? (
                    <Button
                      label={gt`Retry failed`}
                      onPress={() => {
                        const failed = migrationBatch.items.filter(
                          (item) => item.status === "failed",
                        );
                        void runMigrationBatch(failed);
                      }}
                    />
                  ) : null}
                  <Button tone="primary" label={gt`Done`} onPress={() => finishPairing(true)} />
                </View>
              ) : null}
            </View>
          ) : null}
          {signInFirst ? signIn : null}
          {tailscale ? (
            <TailscaleSetup
              onClose={() => setTailscaleChoice(false)}
              discover={
                tailscaleChoice === true &&
                screenFocused &&
                foreground &&
                !cameraActive &&
                !hostInput.trim() &&
                !codeInput.trim()
              }
              onChoose={(origin) => {
                setConfirmedOrigin(origin);
                setHostInput(origin);
                setCodeInput("");
                clearError();
              }}
            />
          ) : (
            <Button
              fullWidth
              icon="point.3.connected.trianglepath.dotted"
              label={gt`Connect with ${{ product: "Tailscale" }}`}
              onPress={() => {
                setScannerPaused(true);
                setTailscaleChoice(true);
              }}
            />
          )}
          <PairingScanCard
            compact={signInFirst || tailscale}
            tailscale={tailscale}
            cameraActive={cameraActive}
            onScan={handleQrScan}
            onScanPress={() => void handleScanPress()}
          />

          <View collapsable={false} className="gap-2">
            <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
              {tailscale
                ? gt`Enter your computer’s ${{ product: "Tailscale" }} address or paste a pairing link`
                : gt`Or enter the address and code`}
            </Text>
            <View
              collapsable={false}
              className={cn(
                "overflow-hidden rounded-[26px] border-continuous border bg-grouped-card",
                pairingConnectionError ? "border-danger-foreground" : "border-transparent",
              )}
            >
              <PairingInputRow
                label={gt`Address`}
                keyboardType="url"
                placeholder={tailscale ? "https://desktop.example.ts.net" : "192.168.1.100:3773"}
                value={hostInput}
                onChangeText={handleHostChange}
              />
              <View className="ml-4 border-t border-border-subtle" />
              <PairingInputRow
                label={gt({ context: "pairing code field" })`Code`}
                placeholder={gt`Pairing code`}
                returnKeyType="go"
                value={codeInput}
                onChangeText={handleCodeChange}
                onSubmitEditing={() => {
                  if (!connectDisabled) void handleSubmit();
                }}
              />
            </View>
            {pairingConnectionError || linked || !tailscale ? (
              <Text
                accessibilityLiveRegion="polite"
                className={cn(
                  "px-4 text-sm leading-normal",
                  pairingConnectionError ? "text-danger-foreground" : "text-foreground-muted",
                )}
              >
                {pairingConnectionError ??
                  (linked
                    ? gt`Create a pairing code on ${{ environment: linked.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`
                    : gt`For machines on your local network or tailnet. The machine keeps its own provider credentials.`)}
              </Text>
            ) : null}
            {tailscale && address ? (
              <TailscaleActions
                key={JSON.stringify([address.origin, routeFor, accountOrigin])}
                origin={address.origin}
                accountOrigin={accountOrigin}
                confirmed={confirmedOrigin === accountOrigin}
                onPaired={() => {
                  onChangeConnectionPairingUrl("");
                  finishPairing(true);
                }}
                routeFor={routeFor}
                disabled={connecting}
                hasCode={codeInput.trim() !== ""}
                onConnect={() => void handleSubmit()}
              />
            ) : null}
          </View>

          {account === "signed-in" && !addsRoute ? <T3ConnectSection /> : null}
          {!signInFirst ? signIn : null}
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}

function TailscaleSetup(props: {
  readonly onClose: () => void;
  readonly discover: boolean;
  readonly onChoose: (origin: string) => void;
}) {
  const [search, setSearch] = useState(0);
  const gt = useGT();
  const state: Network.NetworkState & { readonly pathId?: string } = Network.useNetworkState();
  const hint =
    Platform.OS !== "android" || state.isConnected !== true
      ? gt`Connect this device and your computer to the same tailnet.`
      : state.pathId || state.type === Network.NetworkStateType.VPN
        ? gt`VPN detected. Check that both devices are on the same tailnet.`
        : gt`No VPN detected. Turn on ${{ product: "Tailscale" }} on this device and your computer.`;
  return (
    <View className="gap-1 rounded-[26px] bg-grouped-card px-4 pb-4 pt-2">
      <View className="flex-row items-center gap-3">
        <SymbolView
          name="point.3.connected.trianglepath.dotted"
          size={22}
          tintColorClassName="accent-icon"
        />
        <Text className="flex-1 font-t3-medium text-base">Tailscale</Text>
        <Button size="compact" tone="text" label={gt`Hide`} onPress={props.onClose} />
      </View>
      <Text
        accessibilityLiveRegion="polite"
        className="text-sm leading-normal text-foreground-muted"
      >
        {hint}
      </Text>
      {props.discover ? (
        <NearbyComputers
          key={search}
          onChoose={props.onChoose}
          onRetry={() => setSearch(search + 1)}
        />
      ) : null}
    </View>
  );
}

function useConfirmPairingAddress() {
  const gt = useGT();
  return (origin: string) =>
    new Promise<boolean>((resolve) => {
      Dialog.alert(
        gt`Use this address?`,
        gt`Only continue if ${{ address: origin }} matches the address shown on your computer.`,
        [
          { text: gt`Cancel`, style: "cancel", onPress: () => resolve(false) },
          { text: gt`Continue`, onPress: () => resolve(true) },
        ],
        { onDismiss: () => resolve(false) },
      );
    });
}

function NearbyComputers({
  onChoose,
  onRetry,
}: {
  readonly onChoose: (origin: string) => void;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const confirmAddress = useConfirmPairingAddress();
  const [hosts, setHosts] = useState<readonly string[] | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listen to native DNS-SD only while this setup is visible
  useEffect(
    () =>
      browseNearbyPairingHosts((found) => {
        const native = requireOptionalNativeModule<{
          addListener(
            name: "onPairingService",
            listener: (service: { host: string; port: number }) => void,
          ): { remove(): void };
        }>("T3PairingDiscovery");
        const subscription = native?.addListener("onPairingService", ({ host, port }) =>
          found(host, port),
        );
        return subscription ? () => subscription.remove() : undefined;
      }, setHosts),
    [],
  );

  const choose = async (origin: string) => {
    if (await confirmAddress(origin)) onChoose(origin);
  };
  return (
    <View className="mt-2 gap-1 border-t border-border-subtle pt-3">
      <Text
        accessibilityLiveRegion="polite"
        className="text-sm leading-normal text-foreground-muted"
      >
        {hosts === null
          ? gt`Looking for nearby computers…`
          : hosts.length === 0
            ? gt`No computers found. Try the same Wi-Fi network or use a pairing link.`
            : gt`Nearby computers`}
      </Text>
      {hosts?.map((origin) => (
        <Pressable
          key={origin}
          accessibilityRole="button"
          accessibilityLabel={origin}
          onPress={() => void choose(origin)}
          className="min-h-12 flex-row items-center gap-3 active:opacity-70"
        >
          <Text className="flex-1 text-base text-primary-text">{origin}</Text>
          <SymbolView name="chevron.right" size={16} tintColorClassName="accent-chevron" />
        </Pressable>
      ))}
      {hosts?.length === 0 ? (
        <Button tone="text" size="compact" label={gt`Try again`} onPress={onRetry} />
      ) : null}
    </View>
  );
}

function TailscaleActions(props: {
  readonly origin: string;
  readonly accountOrigin: string | null;
  readonly confirmed: boolean;
  readonly onPaired: () => void;
  readonly routeFor: EnvironmentId | undefined;
  readonly disabled: boolean;
  readonly hasCode: boolean;
  readonly onConnect: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const confirmAddress = useConfirmPairingAddress();
  const [check, setCheck] = useState<
    "checking" | "reachable" | "unreachable" | "pairing" | "failed" | null
  >(null);
  const request = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an edited address, scanner, or hidden form invalidates the outstanding approval and its code
  useLayoutEffect(() => () => request.current?.abort(), []);
  const pairWithAccount = async () => {
    const origin = props.accountOrigin;
    if (!origin || request.current || props.disabled || check === "checking") return;
    const controller = new AbortController();
    request.current = controller;
    const active = () => !controller.signal.aborted && navigation.isFocused() && isAppActive();
    const submit = async () => {
      if (!props.confirmed && !(await confirmAddress(origin))) return;
      if (!active()) return;
      setCheck("pairing");
      const code = await requestTailscalePairing(origin, controller.signal);
      const result =
        code && active()
          ? await runAtomCommand(
              appAtomRegistry,
              connectPairingUrl,
              {
                pairingUrl: buildPairingUrl(origin, code),
                ...(props.routeFor === undefined ? {} : { expectedEnvironmentId: props.routeFor }),
              },
              { signal: controller.signal, reportFailure: false, reportDefect: false },
            )
          : null;
      if (!active()) return;
      if (result?._tag === "Success") props.onPaired();
      else setCheck("failed");
    };
    try {
      await submit();
    } catch {
      if (active()) setCheck("failed");
    }
    request.current = null;
  };
  const checkAddress = async () => {
    setCheck("checking");
    const result = await runAtomCommand(appAtomRegistry, reachesEnvironment, {
      host: props.origin,
      environmentId: props.routeFor ?? null,
    });
    setCheck(result._tag === "Success" && result.value ? "reachable" : "unreachable");
  };
  return (
    <View className="gap-2">
      {check === "failed" ? (
        <Text
          accessibilityLiveRegion="polite"
          className="px-4 text-sm leading-normal text-danger-foreground"
        >
          {gt`Couldn’t pair. Check that both devices use the same ${{ product: "Tailscale" }} account or use a pairing link.`}
        </Text>
      ) : check === "reachable" || check === "unreachable" ? (
        <Text
          accessibilityLiveRegion="polite"
          className="px-4 text-sm leading-normal text-foreground-muted"
        >
          {check === "reachable"
            ? gt`${{ product: "AK Code" }} answered at this address.`
            : gt`Couldn’t verify this computer. Check the address and ${{ product: "Tailscale" }} on both devices.`}
        </Text>
      ) : null}
      {props.accountOrigin ? (
        <Button
          fullWidth
          tone="primary"
          disabled={props.disabled || check === "checking"}
          loading={check === "pairing"}
          label={gt`Pair with my ${{ product: "Tailscale" }} account`}
          onPress={() => void pairWithAccount()}
        />
      ) : null}
      <View className="flex-row gap-2">
        <View className="flex-1">
          <Button
            fullWidth
            disabled={props.disabled || check === "pairing"}
            loading={check === "checking"}
            label={
              check === null
                ? gt`Check address`
                : check === "checking"
                  ? gt`Checking…`
                  : gt`Check again`
            }
            onPress={() => void checkAddress()}
          />
        </View>
        {props.hasCode ? (
          <View className="flex-1">
            <Button
              fullWidth
              tone="primary"
              disabled={props.disabled}
              label={gt`Connect`}
              onPress={props.onConnect}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

const SCAN_CARD_HEIGHT = 250;
const SCAN_RETICLE_SIZE = 150;
const SCAN_RETICLE_TOP = 36;
const SCAN_RETICLE_RADIUS = 28;

function PairingScanCard(props: {
  readonly compact: boolean;
  readonly tailscale: boolean;
  readonly cameraActive: boolean;
  readonly onScan: (result: { readonly data: string }) => void;
  readonly onScanPress: () => void;
}) {
  const gt = useGT();
  const light = useAppearancePreferences().themeAppearance === "light";
  const hint = props.tailscale
    ? props.cameraActive
      ? gt`Scan the QR code on your computer.`
      : gt`On your computer, open Settings → Sharing & access → ${{ feature: "Tailscale HTTPS" }} or run ${{ command: "t3 pair --tailscale" }}.`
    : gt`On desktop, open Sharing & access or run ${{ command: "t3 pair" }}.`;
  if (props.compact && !props.cameraActive) {
    return (
      <View className="overflow-hidden rounded-[26px] border-continuous">
        <ListRow
          icon="qrcode.viewfinder"
          label={gt`Scan QR code`}
          description={hint}
          onPress={props.onScanPress}
        />
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole={props.cameraActive ? undefined : "button"}
      accessibilityLabel={props.cameraActive ? undefined : gt`Scan QR code`}
      disabled={props.cameraActive}
      onPress={props.onScanPress}
      className={cn(
        "overflow-hidden rounded-[26px] border-continuous",
        light ? "bg-white" : "bg-black",
      )}
      style={{ height: SCAN_CARD_HEIGHT }}
    >
      <Svg accessibilityElementsHidden height="100%" style={StyleSheet.absoluteFill} width="100%">
        <Defs>
          <RadialGradient id="pairing-scan-backdrop" cx="50%" cy="50%" r="50%">
            <Stop offset="0%" stopColor={light ? "#f4f4f5" : "#2e2e2e"} />
            <Stop offset="100%" stopColor={light ? "#d9d9dc" : "#0e0e0e"} />
          </RadialGradient>
        </Defs>
        <Rect fill="url(#pairing-scan-backdrop)" height="100%" width="100%" />
      </Svg>

      {props.cameraActive ? (
        <>
          <CameraView
            active
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={props.onScan}
            style={StyleSheet.absoluteFill}
          />
          <FrostedCutout
            cutoutTop={SCAN_RETICLE_TOP}
            cutoutWidth={SCAN_RETICLE_SIZE}
            cutoutHeight={SCAN_RETICLE_SIZE}
            cutoutRadius={SCAN_RETICLE_RADIUS}
            appearance={light ? "light" : "dark"}
          />
        </>
      ) : null}

      <View
        pointerEvents="none"
        className="absolute inset-x-0 items-center gap-3.5"
        style={{ top: SCAN_RETICLE_TOP }}
      >
        <View
          className={cn(
            "items-center justify-center gap-2 border-continuous border-[3px]",
            light ? "border-black/70" : "border-white/80",
          )}
          style={{
            borderRadius: SCAN_RETICLE_RADIUS,
            height: SCAN_RETICLE_SIZE,
            width: SCAN_RETICLE_SIZE,
          }}
        >
          {props.cameraActive ? null : (
            <>
              <SymbolView
                name="qrcode.viewfinder"
                size={44}
                tintColorClassName={light ? "accent-black/60" : "accent-white/70"}
                type="monochrome"
                weight="light"
              />
              <Text
                className={cn("font-t3-medium text-sm", light ? "text-black/70" : "text-white/80")}
              >
                <T>Tap to scan</T>
              </Text>
            </>
          )}
        </View>
        <Text className={cn("text-center text-sm", light ? "text-black/70" : "text-white/80")}>
          {hint}
        </Text>
      </View>
    </Pressable>
  );
}

function T3ConnectSection() {
  const { connectedEnvironments, onSetEnvironmentEnabled, onRemoveEnvironmentPress } =
    useRemoteConnections();
  const { connectedCloudEnvironments } = splitEnvironmentSections({
    connectedEnvironments,
    cloudEnvironments: null,
  });

  return (
    <View collapsable={false} className="gap-2">
      <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
        <T>Or use the managed relay</T>
      </Text>
      <CloudEnvironmentRows
        connectedCloudEnvironments={connectedCloudEnvironments}
        onSetEnvironmentEnabled={onSetEnvironmentEnabled}
        onRemoveEnvironment={onRemoveEnvironmentPress}
        showHeader={false}
      />
    </View>
  );
}

function PairingInputRow({
  label,
  ...inputProps
}: Omit<AppTextInputProps, "accessibilityLabel" | "className"> & {
  readonly label: string;
}) {
  return (
    <View collapsable={false} className="min-h-[48px] flex-row items-center gap-3 px-4">
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="w-20 text-base leading-[23px] text-foreground-muted"
      >
        {label}
      </Text>
      <AppTextInput
        {...inputProps}
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        lineBreakModeIOS="middle"
        textAlignVertical="center"
        className="min-h-[48px] flex-1 self-stretch rounded-none border-0 bg-transparent p-0 text-base leading-[23px]"
      />
    </View>
  );
}
