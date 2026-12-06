import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { T, useGT } from "gt-react-native";
import { ListRow } from "../../components/ui/ListRow";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAuth } from "@clerk/expo";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { pairingHostDescriptor } from "../../connection/onboarding";
import { useEffect, useRef, useState } from "react";
import { Linking, Pressable, StyleSheet, View } from "react-native";
import Svg, { Defs, RadialGradient, Rect, Stop } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { AppText as Text, AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";
import { FrostedCutout } from "../../components/ui/FrostedCutout";
import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";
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
import {
  isCurrentPairingAppLinkInvitation,
  resolvePairingAppLinkInvitation,
} from "./pairingAppLink";
import { splitEnvironmentSections } from "./environmentSections";
import { leaveSettingsPage } from "../settings/settings-navigation";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { m } from "../../i18n/messages";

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
  // A new prefill link replaces whatever the form held.
  return (
    <PairingForm
      key={`${routePairingUrl}:${linked?.environmentId ?? ""}`}
      routePairingUrl={routePairingUrl}
      routeFor={params.routeFor ?? linked?.environmentId}
      linked={linked}
    />
  );
}

export function PairingAppLinkRouteScreen({
  route,
}: StaticScreenProps<{ readonly invitationId: number | null } | undefined>) {
  const focused = useIsFocused();
  const target = focused ? resolvePairingAppLinkInvitation(route.params?.invitationId) : null;
  return (
    <PairingForm
      key={target?.id ?? "invalid"}
      routePairingUrl=""
      routeFor={undefined}
      linked={null}
      confirmation={target}
    />
  );
}

function PairingForm({
  routePairingUrl,
  routeFor,
  linked,
  confirmation,
}: {
  readonly routePairingUrl: string;
  readonly routeFor: EnvironmentId | undefined;
  readonly linked: { readonly label: string; readonly host: string | null } | null;
  readonly confirmation?: ReturnType<typeof resolvePairingAppLinkInvitation>;
}) {
  const gt = useGT();
  const { connectionPairingUrl, onChangeConnectionPairingUrl, onConnectPress } =
    useRemoteConnections();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const [initialPairing] = useState(() => {
    const input = linked ? "" : routePairingUrl || connectionPairingUrl;
    try {
      return { ...parsePairingUrl(input), error: null };
    } catch {
      return { host: input, code: "", error: gt`Invalid pairing link.` };
    }
  });
  const [hostInput, setHostInput] = useState(linked?.host ?? initialPairing.host);
  const [codeInput, setCodeInput] = useState(initialPairing.code);
  const [reviewHost, setReviewHost] = useState(initialPairing.code ? initialPairing.host : null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(initialPairing.error);
  const descriptorResult = useAtomValue(
    pairingHostDescriptor(confirmation === undefined ? reviewHost : (confirmation?.host ?? null)),
  );
  const confirmedHost = AsyncResult.isSuccess(descriptorResult) ? descriptorResult.value : null;
  const descriptorError = AsyncResult.isFailure(descriptorResult)
    ? (errorDisplayMessage(Cause.squash(descriptorResult.cause), m) ??
      gt`Failed to pair with the environment.`)
    : null;
  // The user's own edit or submit dismisses the dev auto-connect report.
  const [ownAttempt, setOwnAttempt] = useState(false);
  const autoConnect = autoConnectReport(
    useAtomValue(devAutoConnectAttemptAtom),
    routePairingUrl,
    ownAttempt,
  );
  const connecting = isSubmitting || autoConnect.connecting;
  const pairingConnectionError = submitError ?? autoConnect.error ?? descriptorError;
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const screenFocused = useIsFocused();
  const mountedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records unmount so a pairing that settles after this form is gone does not update or navigate
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [scannerLocked, setScannerLocked] = useState(false);
  // A good scan parks the camera so it can't re-read the code over later edits.
  const [scanComplete, setScanComplete] = useState(false);

  const headerIconColor = useUniwindTheme()["--color-icon"];

  const connectDisabled =
    connecting ||
    (confirmation === undefined
      ? hostInput.trim().length === 0 || (reviewHost !== null && !confirmedHost)
      : !confirmedHost);

  const clearError = () => {
    setSubmitError(null);
    setOwnAttempt(true);
  };

  const handleHostChange = (value: string) => {
    clearError();
    try {
      const pairing = parsePairingUrl(value);
      if (pairing.code) {
        setHostInput(pairing.host);
        setCodeInput(pairing.code);
        setReviewHost(pairing.host);
        return;
      }
      if (pairing.host === reviewHost) {
        setHostInput(value);
        return;
      }
    } catch {
      setSubmitError(gt`Invalid pairing link.`);
    }
    setHostInput(value);
    if (reviewHost !== null) setCodeInput("");
    setReviewHost(null);
  };

  const handleCodeChange = (value: string) => {
    setCodeInput(value);
    setReviewHost(null);
    clearError();
  };

  const handleScanPress = async () => {
    const permission = await requestCameraPermission();
    if (permission.granted) {
      setScanComplete(false);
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
      const pairingUrl = extractPairingUrlFromQrPayload(data);
      const { host, code } = parsePairingUrl(pairingUrl);
      setHostInput(host);
      setCodeInput(code);
      setReviewHost(host);
      onChangeConnectionPairingUrl(pairingUrl);
      setScanComplete(true);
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

  const isCurrentConfirmation = () =>
    confirmation === undefined ||
    (confirmation !== null &&
      navigation.isFocused() &&
      isCurrentPairingAppLinkInvitation(confirmation.id));

  const handleSubmit = async () => {
    if (connectDisabled || !isCurrentConfirmation()) return;
    setOwnAttempt(true);
    let pairingUrl = confirmation?.pairingUrl;
    if (pairingUrl === undefined) {
      try {
        parsePairingUrl(hostInput);
        pairingUrl = buildPairingUrl(hostInput, codeInput);
      } catch {
        setSubmitError(gt`Invalid pairing link.`);
        return;
      }
    }
    setSubmitError(null);
    setIsSubmitting(true);
    if (confirmation === undefined) onChangeConnectionPairingUrl(pairingUrl);
    const outcome = confirmedHost
      ? await onConnectPress(pairingUrl, routeFor, confirmedHost.environmentId)
      : await onConnectPress(pairingUrl, routeFor);
    if (!mountedRef.current || !isCurrentConfirmation()) return;
    setIsSubmitting(false);
    setSubmitError(outcome.error);
    if (!navigation.isFocused()) return;
    void Haptics.notificationAsync(
      outcome.ok
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Error,
    );
    if (outcome.ok) {
      // Replacing with Home would nest it inside any sheet below; return to the opener.
      if (!navigation.canGoBack()) {
        navigation.dispatch(StackActions.replace("Home"));
      } else {
        // Added from the Settings list, the new environment shows on Environments.
        leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsEnvironments");
      }
    }
  };

  return (
    <SettingsScreen
      title={linked ? gt`Connect to ${{ environment: linked.label }}` : gt`Add environment`}
      actions={[
        {
          accessibilityLabel: connecting
            ? gt({ context: "connection status" })`Connecting`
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
          paddingTop: 4,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        {confirmation !== undefined ? (
          <View className="gap-2 rounded-[26px] bg-grouped-card p-4">
            {confirmation && (
              <>
                {confirmedHost && (
                  <Text className="text-base font-t3-bold text-foreground">
                    {confirmedHost.label}
                  </Text>
                )}
                <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Address`}</Text>
                <Text selectable className="text-base text-foreground">
                  {confirmation.host}
                </Text>
                {!confirmedHost && !descriptorError && (
                  <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
                    {gt`Checking…`}
                  </Text>
                )}
              </>
            )}
            {(!confirmation || pairingConnectionError) && (
              <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
                {pairingConnectionError ?? gt`Invalid pairing link.`}
              </Text>
            )}
          </View>
        ) : (
          <View collapsable={false} className="gap-6.5">
            <PairingScanCard
              cameraActive={cameraPermission?.granted === true && screenFocused && !scanComplete}
              onScan={handleQrScan}
              onScanPress={() => {
                void handleScanPress();
              }}
            />

            <View collapsable={false} className="gap-2">
              <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
                <T>Or enter it</T>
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
                  placeholder="192.168.1.100:3773"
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
              <Text
                accessibilityLiveRegion="polite"
                className={cn(
                  "px-4 text-sm leading-normal",
                  pairingConnectionError ? "text-danger-foreground" : "text-foreground-muted",
                )}
              >
                {pairingConnectionError ??
                  (reviewHost !== null
                    ? (confirmedHost?.label ?? gt`Checking…`)
                    : linked
                      ? gt`Create a pairing code on ${{ environment: linked.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`
                      : gt`Connect over your local network, tailnet, or a Y3 Connect gateway. The machine keeps its own provider credentials.`)}
              </Text>
            </View>

            {hasCloudPublicConfig() ? <T3ConnectSection /> : null}
          </View>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

const SCAN_CARD_HEIGHT = 250;
const SCAN_RETICLE_SIZE = 150;
const SCAN_RETICLE_TOP = 36;
const SCAN_RETICLE_RADIUS = 28;

function PairingScanCard(props: {
  readonly cameraActive: boolean;
  readonly onScan: (result: { readonly data: string }) => void;
  readonly onScanPress: () => void;
}) {
  const gt = useGT();
  const light = useAppearancePreferences().themeAppearance === "light";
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
          {gt`Scan the code from ${{ command: "t3 pair" }} or desktop Connections settings`}
        </Text>
      </View>
    </Pressable>
  );
}

function T3ConnectSection() {
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const navigation = useNavigation();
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
      {isSignedIn ? (
        <CloudEnvironmentRows
          connectedCloudEnvironments={connectedCloudEnvironments}
          onSetEnvironmentEnabled={onSetEnvironmentEnabled}
          onRemoveEnvironment={onRemoveEnvironmentPress}
          showHeader={false}
        />
      ) : (
        <ListRow
          label={gt`Sign in to ${{ product: "T3 Connect" }}`}
          description={gt`Reach your machines from anywhere, no network setup.`}
          disabled={!isLoaded}
          onPress={() => navigation.navigate("SettingsAuth")}
        />
      )}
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
