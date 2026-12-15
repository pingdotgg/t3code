import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useMessages, T, useGT } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { ListRow } from "../../components/ui/ListRow";
import { RowPressable } from "../../components/ui/RowPressable";
import { useResolveClassNames } from "uniwind";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAuth } from "@clerk/expo";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useState } from "react";
import { Linking, Platform, Pressable, StyleSheet, View } from "react-native";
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
import { splitEnvironmentSections } from "./environmentSections";
import { usePhoneServerSettings } from "../../state/phone-server-settings";
import { deviceRuntime, supportsDeviceRuntime } from "../device-runtime/device-runtime";
import { useWorkspaceEnvironments } from "../../state/workspace";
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
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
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
  const mountedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records unmount so a pairing that settles after this form is gone does not update or navigate
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [scannerLocked, setScannerLocked] = useState(false);
  const showSignIn = account === "signed-out" || account === "loading";
  const signInFirst = showSignIn && !routeFor && !routePairingUrl;
  // Wait for a tap when sign-in comes first, and park the camera after a good scan.
  const [scannerPaused, setScannerPaused] = useState(signInFirst);
  const cameraActive = cameraPermission?.granted === true && screenFocused && !scannerPaused;

  const headerIconColor = useUniwindTheme()["--color-icon"];

  const connectDisabled = connecting || hostInput.trim().length === 0;

  const clearError = () => {
    setSubmitError(null);
    setOwnAttempt(true);
  };

  const handleHostChange = (value: string) => {
    const pairing = parsePairingUrl(value);
    if (pairing.code) {
      setHostInput(pairing.host);
      setCodeInput(pairing.code);
    } else {
      setHostInput(value);
    }
    clearError();
  };

  const handleCodeChange = (value: string) => {
    setCodeInput(value);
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
      const pairingUrl = extractPairingUrlFromQrPayload(data);
      const { host, code } = parsePairingUrl(pairingUrl);
      setHostInput(host);
      setCodeInput(code);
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
          paddingTop: signInFirst ? 16 : 4,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <View collapsable={false} className="gap-6.5">
          {signInFirst ? signIn : null}
          <PairingScanCard
            compact={signInFirst}
            cameraActive={cameraActive}
            onScan={handleQrScan}
            onScanPress={() => void handleScanPress()}
          />

          <View collapsable={false} className="gap-2">
            <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
              {gt`Or enter the address and code`}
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
                (linked
                  ? gt`Create a pairing code on ${{ environment: linked.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`
                  : gt`For machines on your local network or tailnet. The machine keeps its own provider credentials.`)}
            </Text>
          </View>

          {account === "signed-in" ? <T3ConnectSection /> : null}
          {!signInFirst ? signIn : null}
          {deviceRuntime !== null ? <PhoneSection /> : null}
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}

const SCAN_CARD_HEIGHT = 250;
const SCAN_RETICLE_SIZE = 150;
const SCAN_RETICLE_TOP = 36;
const SCAN_RETICLE_RADIUS = 28;

function PairingScanCard(props: {
  readonly compact: boolean;
  readonly cameraActive: boolean;
  readonly onScan: (result: { readonly data: string }) => void;
  readonly onScanPress: () => void;
}) {
  const gt = useGT();
  const light = useAppearancePreferences().themeAppearance === "light";
  const hint = gt`On desktop, open Sharing & access or run ${{ command: "t3 pair" }}.`;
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

function PhoneSection() {
  const navigation = useNavigation();
  const routeName = useRoute().name;
  const settings = usePhoneServerSettings();
  const phone = useWorkspaceEnvironments().find(
    (environment) => environment.environmentId === settings?.environmentId,
  );
  const [supported] = useState(supportsDeviceRuntime);
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const gt = useGT();
  const description = !supported
    ? gt`Needs a 64-bit phone`
    : phone
      ? gt`Set up as ${{ name: phone.environmentLabel }}`
      : gt`Claude Code, Codex or Muse Code on this phone`;
  return (
    <View collapsable={false} className="gap-2">
      <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
        <T>Or run on this phone</T>
      </Text>
      <View collapsable={false} className="overflow-hidden rounded-[24px] bg-grouped-card">
        <RowPressable
          accessibilityRole="button"
          accessibilityLabel={gt`Run agents on this phone, ${{ description }}`}
          accessibilityState={{ disabled: !supported }}
          disabled={!supported}
          android_ripple={{ color: rippleStyle.backgroundColor }}
          unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
          onPress={() => {
            // The root sheet gives way to the setup page instead of stacking under it.
            if (routeName === "ConnectionsNew") {
              navigation.dispatch(StackActions.replace("PhoneSetup"));
            } else {
              navigation.navigate("PhoneSetup");
            }
          }}
          className={cn(
            "flex-row items-center gap-3 bg-grouped-card px-4 py-3.5",
            !supported && "opacity-45",
          )}
        >
          <View className="min-w-0 flex-1 gap-0.5">
            <View className="min-w-0 flex-row items-center gap-2">
              <SymbolView name="iphone" size={14} tintColorClassName="accent-foreground-muted" />
              <Text
                className="min-w-0 flex-shrink text-base font-t3-bold leading-snug text-foreground"
                numberOfLines={1}
              >
                <T>Run agents on this phone</T>
              </Text>
            </View>
            <Text className="text-xs text-foreground-muted">{description}</Text>
          </View>
          <SymbolView
            name="chevron.right"
            size={14}
            tintColorClassName="accent-chevron"
            type="monochrome"
            weight="semibold"
          />
        </RowPressable>
      </View>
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
