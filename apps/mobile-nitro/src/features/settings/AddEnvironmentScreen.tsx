import { useAtomValue } from "@effect/atom-react";
import { hasRelayRoute } from "@t3tools/client-runtime/connection";
import {
  browseNearbyPairingHosts,
  mobilePairingAddress,
  type MobileMigrationBundleEntry,
  parseMobileMigrationQrPayload,
  requestTailscalePairing,
  tailscalePairingOrigin,
} from "@t3tools/client-runtime/mobile-pairing";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Platform } from "nitro-ui-core";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import { t3Platform } from "../../platform/native.ts";
import {
  currentAppState,
  currentNetworkPath,
  onNetworkPathChange,
} from "../../platform/deviceSignals.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import {
  reachesEnvironment,
  connectExpectedPairingUrl,
  connectPairingUrl,
  environmentPresentations,
} from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { cameraPermission, QrScanner, requestCameraPermission } from "../../ui/QrScanner.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { FieldRow } from "./controls.tsx";
import { CloudEnvironmentRows } from "./EnvironmentRows.tsx";
import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing.ts";
import { openAccount } from "./T3ConnectProfilePage.tsx";

const SCAN_CARD_HEIGHT = 250;
const SCAN_RETICLE_SIZE = 150;
const SCAN_RETICLE_TOP = 36;
const SCAN_RETICLE_RADIUS = 28;

function firstError(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
}

export function AddEnvironmentScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // A pairing link (`t3nitro://connections/new?pairingUrl=…`) fills the form; it never connects.
  const params = useRoute().params as SettingsRoutes["AddEnvironment"];
  const linkedPairingUrl = params?.pairingUrl ?? "";
  const [prefilledFrom, setPrefilledFrom] = useState(linkedPairingUrl);
  const [host, setHost] = useState(() => parsePairingUrl(linkedPairingUrl).host);
  const [code, setCode] = useState(() => parsePairingUrl(linkedPairingUrl).code);
  const [tailscaleChoice, setTailscaleChoice] = useState<boolean | null>(null);
  const [confirmedOrigin, setConfirmedOrigin] = useState<string | null>(null);
  const address = mobilePairingAddress(host);
  const tailscale = tailscaleChoice ?? address?.suggestTailscale ?? false;
  // Remounts the uncontrolled fields when a scan or a pasted link fills them.
  const [fieldsKey, setFieldsKey] = useState(0);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [migrationBatch, setMigrationBatch] = useState<{
    readonly running: boolean;
    readonly items: ReadonlyArray<{
      readonly label: string;
      readonly pairingUrl: string;
      readonly status: "pending" | "pairing" | "paired" | "failed";
      readonly error?: string;
    }>;
  } | null>(null);
  const [cameraGranted, setCameraGranted] = useState(() => cameraPermission() === "granted");
  const signedIn = useAtomValue(cloudAccountAtom) !== null;
  const loaded = useAtomValue(cloudAccountLoadedAtom);
  const routeFor = params?.routeFor;
  const showSignIn = !signedIn && params?.mode !== "direct" && routeFor === undefined;
  const signInFirst = showSignIn && !linkedPairingUrl && !tailscale;
  // Wait for a tap when sign-in comes first, and park the camera after a good scan.
  const [scannerPaused, setScannerPaused] = useState(signInFirst);
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const connectDisabled = connecting || host.trim() === "" || (tailscale && !code.trim());

  const fill = (next: { readonly host: string; readonly code: string }) => {
    setConfirmedOrigin(null);
    setHost(next.host);
    setCode(next.code);
    setTailscaleChoice((choice) => (choice === true ? true : null));
    setScannerPaused(true);
    setFieldsKey((key) => key + 1);
  };
  // A second link over the open form replaces its params; refill from it.
  if (linkedPairingUrl !== prefilledFrom) {
    setPrefilledFrom(linkedPairingUrl);
    if (linkedPairingUrl !== "") {
      fill(parsePairingUrl(linkedPairingUrl));
      setError(null);
    }
  }

  const runMigrationBatch = async (entries: ReadonlyArray<MobileMigrationBundleEntry>) => {
    setScannerPaused(true);
    setError(null);
    setMigrationBatch({
      running: true,
      items: entries.map((entry) => ({
        label: entry.label,
        pairingUrl: entry.pairingUrl,
        status: "pending",
      })),
    });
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
      const result = await runAtomCommand(appAtomRegistry, connectPairingUrl, entry.pairingUrl);
      if (!mountedRef.current) return;
      const ok = result._tag === "Success";
      const errMsg = ok ? undefined : firstError(result.cause);
      setMigrationBatch((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item, idx) =>
                idx === i
                  ? {
                      ...item,
                      status: ok ? "paired" : "failed",
                      ...(errMsg ? { error: errMsg } : {}),
                    }
                  : item,
              ),
            }
          : prev,
      );
    }
    if (!mountedRef.current) return;
    setMigrationBatch((prev) => (prev ? { ...prev, running: false } : prev));
  };

  // A pasted pairing link fills both fields, whichever one it lands in. Split a pasted link only:
  // refilling remounts the fields, which would end typing mid-link.
  const fillFromPastedLink = (value: string, previous: string): boolean => {
    if (value.length - previous.length <= 1) return false;
    const pairing = parsePairingUrl(value);
    if (!pairing.code) return false;
    fill(pairing);
    return true;
  };

  const onHostChange = (value: string) => {
    setConfirmedOrigin(null);
    const bundle = parseMobileMigrationQrPayload(value);
    if (bundle && routeFor === undefined) {
      void runMigrationBatch(bundle.entries);
      return;
    }
    if (!fillFromPastedLink(value, host)) {
      setHost(value);
      if (tailscalePairingOrigin(value)) setScannerPaused(true);
    }
    setError(null);
  };

  const onCodeChange = (value: string) => {
    setConfirmedOrigin(null);
    if (!fillFromPastedLink(value, code)) setCode(value);
    setError(null);
  };

  const scanPress = async () => {
    if (await requestCameraPermission()) {
      setCameraGranted(true);
      setScannerPaused(false);
      return;
    }
    if (cameraPermission() === "undetermined") return;
    const choice = await showAlert(
      mNow(msg("Camera access needed")),
      mNow(msg("Camera access was denied for this app. Open Settings to enable it.")),
      [{ title: mNow(msg("Cancel")), style: "cancel" }, { title: mNow(msg("Open Settings")) }],
    );
    if (choice === 1) t3Platform().openAppSettings();
  };

  const onScan = (data: string) => {
    if (scannerPaused) return;
    const bundle = parseMobileMigrationQrPayload(data);
    if (bundle && routeFor === undefined) {
      void runMigrationBatch(bundle.entries);
      return;
    }
    try {
      fill(parsePairingUrl(extractPairingUrlFromQrPayload(data)));
      setError(null);
    } catch (scanError) {
      setScannerPaused(true);
      void showAlert(
        mNow(msg("Invalid QR code")),
        scanError instanceof Error
          ? scanError.message
          : mNow(msg("Scanned QR code was not recognized.")),
      ).then(() => setScannerPaused(false));
    }
  };

  const submit = () => {
    if (connectDisabled) return;
    dismissKeyboard();
    setConnecting(true);
    setError(null);
    const pairingUrl = buildPairingUrl(host, code);
    const paired = registerPairing(pairingUrl, routeFor);
    void paired.then((result) => {
      if (!mountedRef.current) return;
      setConnecting(false);
      if (result._tag !== "Success") {
        setError(firstError(result.cause));
        return;
      }
      if (!navigation.isFocused()) return;
      navigation.goBack();
    });
  };

  const cameraActive = cameraGranted && !scannerPaused;
  const accountOrigin =
    tailscale && focused && foreground && !cameraActive && !code.trim()
      ? tailscalePairingOrigin(host)
      : null;
  const light = theme.appearance === "light";
  const overlay = light ? "rgba(0, 0, 0, 0.7)" : "rgba(255, 255, 255, 0.8)";

  const scanHint = tailscale
    ? cameraActive
      ? m(msg("Scan the QR code on your computer."))
      : m(
          msg`On your computer, open Settings → Sharing & access → ${{ feature: "Tailscale HTTPS" }} or run ${{ command: "t3 pair --tailscale" }}.`,
        )
    : m(msg`On desktop, open Sharing & access or run ${{ command: "t3 pair" }}.`);
  const signIn = showSignIn ? (
    <View key="sign-in" layout={{ gap: 8 }}>
      <Button
        fullWidth
        tone="primary"
        label={m(msg`Sign in to ${{ product: "T3 Connect" }}`)}
        disabled={!loaded}
        onPress={openAccount}
      />
      <Text
        fontSize={14}
        lineHeight={20}
        color={theme.secondary}
        numberOfLines={0}
        textAlign="center"
        layout={{ paddingLeft: 8, paddingRight: 8 }}
      >
        {m(msg("Connect to all your computers automatically."))}
      </Text>
    </View>
  ) : null;

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        confirm={{
          label: routeFor === undefined ? m(msg("Add environment")) : m(msg("Add route")),
          onPress: submit,
          disabled: connectDisabled,
          busyLabel: connecting ? m(msg({ context: "connection status" })`Connecting`) : undefined,
        }}
      />
      <ScrollPage
        lazy
        gap={26}
        paddingTop={signInFirst ? 16 : 4}
        paddingBottom={24}
        paddingHorizontal={16}
        background={theme.screen}
      >
        {migrationBatch ? (
          <GroupedSection
            key="migration-batch"
            title={
              migrationBatch.running
                ? m(msg("Pairing AK Code devices…"))
                : m(msg("Device migration complete"))
            }
          >
            {migrationBatch.items.map((item) => (
              <GroupedRow
                key={item.pairingUrl}
                title={item.label}
                subtitle={item.error}
                subtitleLines={2}
                detail={
                  item.status === "paired"
                    ? m(msg("Paired"))
                    : item.status === "pairing"
                      ? m(msg("Pairing…"))
                      : item.status === "failed"
                        ? m(msg("Failed"))
                        : m(msg("Waiting"))
                }
              />
            ))}
            {!migrationBatch.running &&
            migrationBatch.items.some((item) => item.status === "failed") ? (
              <GroupedRow
                key="retry-failed"
                title={m(msg("Retry failed"))}
                onPress={() => {
                  const failed = migrationBatch.items.filter((item) => item.status === "failed");
                  void runMigrationBatch(failed);
                }}
              />
            ) : null}
            {!migrationBatch.running ? (
              <GroupedRow
                key="migration-done"
                title={m(msg("Done"))}
                onPress={() => {
                  if (navigation.isFocused()) navigation.goBack();
                }}
              />
            ) : null}
          </GroupedSection>
        ) : null}
        {signInFirst ? signIn : null}
        {tailscale ? (
          <TailscaleSetup
            key="tailscale"
            onClose={() => setTailscaleChoice(false)}
            discover={
              tailscaleChoice === true &&
              focused &&
              foreground &&
              !cameraActive &&
              !host.trim() &&
              !code.trim()
            }
            onChoose={(origin) => {
              fill({ host: origin, code: "" });
              setConfirmedOrigin(origin);
              setError(null);
            }}
          />
        ) : (
          <Button
            key="tailscale"
            fullWidth
            icon="point.3.connected.trianglepath.dotted"
            label={m(msg`Connect with ${{ product: "Tailscale" }}`)}
            onPress={() => {
              setScannerPaused(true);
              setTailscaleChoice(true);
            }}
          />
        )}
        {(signInFirst || tailscale) && !cameraActive ? (
          <GroupedSection key="scan">
            <GroupedRow
              icon="qrcode.viewfinder"
              title={m(msg("Scan QR code"))}
              subtitle={scanHint}
              subtitleLines={0}
              onPress={() => void scanPress()}
              chevron
            />
          </GroupedSection>
        ) : (
          <Pressable
            key="scan"
            onPress={cameraActive ? () => undefined : () => void scanPress()}
            layout={{ height: SCAN_CARD_HEIGHT, overflow: "hidden" }}
            style={{ background: light ? "#e4e4e7" : "#1a1a1a", cornerRadius: 26 }}
          >
            {cameraActive ? (
              <QrScanner
                active
                onScan={onScan}
                layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              />
            ) : null}
            <View
              layout={{
                position: "absolute",
                top: SCAN_RETICLE_TOP,
                left: 0,
                right: 0,
                alignItems: "center",
                gap: 14,
              }}
            >
              <View
                layout={{
                  width: SCAN_RETICLE_SIZE,
                  height: SCAN_RETICLE_SIZE,
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 8,
                  borderWidth: 3,
                }}
                style={{ borderColor: overlay, cornerRadius: SCAN_RETICLE_RADIUS }}
              >
                {cameraActive ? null : (
                  <>
                    <Icon name="qrcode.viewfinder" size={44} color={overlay} />
                    <Text fontSize={14} fontWeight="medium" color={overlay}>
                      {m(msg("Tap to scan"))}
                    </Text>
                  </>
                )}
              </View>
              <Text fontSize={14} color={overlay} numberOfLines={0}>
                {scanHint}
              </Text>
            </View>
          </Pressable>
        )}

        <View key="enter" layout={{ gap: 8 }}>
          <Text
            fontSize={14}
            fontWeight="medium"
            color={theme.secondary}
            layout={{ paddingLeft: 16 }}
          >
            {tailscale
              ? m(
                  msg`Enter your computer’s ${{ product: "Tailscale" }} address or paste a pairing link`,
                )
              : m(msg("Or enter the address and code"))}
          </Text>
          <View
            layout={{ overflow: "hidden", borderWidth: 1 }}
            style={{
              background: theme.groupedCard,
              borderColor: error === null ? theme.screenClear : theme.danger,
              cornerRadius: 26,
            }}
          >
            <FieldRow
              key={`host:${fieldsKey}`}
              label={m(msg("Address"))}
              placeholder={tailscale ? "https://desktop.example.ts.net" : "192.168.1.100:3773"}
              defaultValue={host}
              onChange={onHostChange}
            />
            <View layout={{ height: 1, marginLeft: 18 }} style={{ background: theme.separator }} />
            <FieldRow
              key={`code:${fieldsKey}`}
              label={m(msg({ context: "pairing code field" })`Code`)}
              placeholder={m(msg("Pairing code"))}
              defaultValue={code}
              onChange={onCodeChange}
            />
          </View>
          {error || !tailscale ? (
            <Text
              fontSize={14}
              lineHeight={20}
              color={error === null ? theme.secondary : theme.danger}
              numberOfLines={0}
              layout={{ paddingLeft: 16, paddingRight: 16 }}
            >
              {error ??
                m(
                  msg(
                    "For machines on your local network or tailnet. The machine keeps its own provider credentials.",
                  ),
                )}
            </Text>
          ) : null}
          {tailscale && address ? (
            <TailscaleActions
              key={JSON.stringify([address.origin, routeFor, accountOrigin])}
              routeFor={routeFor}
              origin={address.origin}
              accountOrigin={accountOrigin}
              confirmed={confirmedOrigin === accountOrigin}
              onPaired={() => {
                if (navigation.isFocused()) navigation.goBack();
              }}
              disabled={connecting}
              hasCode={code.trim() !== ""}
              onConnect={submit}
            />
          ) : null}
        </View>

        {signedIn && routeFor === undefined ? <T3ConnectSection key="connect" /> : null}
        {!signInFirst ? signIn : null}
      </ScrollPage>
    </View>
  );
}

function androidVpnDetected() {
  const path = currentNetworkPath();
  return Platform.OS === "android" && path.status === "online" ? path.kind.includes(":") : null;
}

function TailscaleSetup(props: {
  readonly onClose: () => void;
  readonly discover: boolean;
  readonly onChoose: (origin: string) => void;
}) {
  const [search, setSearch] = useState(0);
  const theme = useTheme();
  const m = useMessages();
  const vpn = useSyncExternalStore(onNetworkPathChange, androidVpnDetected);
  const hint =
    vpn === null
      ? m(msg("Connect this device and your computer to the same tailnet."))
      : vpn
        ? m(msg("VPN detected. Check that both devices are on the same tailnet."))
        : m(
            msg`No VPN detected. Turn on ${{ product: "Tailscale" }} on this device and your computer.`,
          );
  return (
    <View
      layout={{ gap: 4, paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 16 }}
      style={{ background: theme.groupedCard, cornerRadius: 26 }}
    >
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Icon name="point.3.connected.trianglepath.dotted" size={22} color={theme.foreground} />
        <Text fontWeight="medium" fontSize={16} color={theme.foreground} layout={{ flex: 1 }}>
          Tailscale
        </Text>
        <Button compact tone="text" label={m(msg("Hide"))} onPress={props.onClose} />
      </View>
      <Text fontSize={14} lineHeight={20} numberOfLines={0} color={theme.secondary}>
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

async function confirmPairingAddress(origin: string) {
  const choice = await showAlert(
    mNow(msg("Use this address?")),
    mNow(msg`Only continue if ${{ address: origin }} matches the address shown on your computer.`),
    [{ title: mNow(msg("Cancel")), style: "cancel" }, { title: mNow(msg("Continue")) }],
  );
  return choice === 1;
}

function NearbyComputers({
  onChoose,
  onRetry,
}: {
  readonly onChoose: (origin: string) => void;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [hosts, setHosts] = useState<readonly string[] | null>(null);
  useEffect(
    () =>
      browseNearbyPairingHosts((found) => {
        const platform = t3Platform();
        if (typeof platform.setPairingDiscoveryListener !== "function") return;
        platform.setPairingDiscoveryListener(found);
        return () => platform.setPairingDiscoveryListener(undefined);
      }, setHosts),
    [],
  );

  const choose = async (origin: string) => {
    if (await confirmPairingAddress(origin)) onChoose(origin);
  };
  return (
    <View layout={{ marginTop: 8, gap: 4 }}>
      <View layout={{ height: 1, marginBottom: 8 }} style={{ background: theme.separator }} />
      <Text fontSize={14} lineHeight={20} numberOfLines={0} color={theme.secondary}>
        {hosts === null
          ? m(msg("Looking for nearby computers…"))
          : hosts.length === 0
            ? m(msg("No computers found. Try the same Wi-Fi network or use a pairing link."))
            : m(msg("Nearby computers"))}
      </Text>
      {hosts?.map((origin) => (
        <Pressable
          key={origin}
          accessibilityTitle={origin}
          onPress={() => void choose(origin)}
          layout={{ flexDirection: "row", gap: 12, minHeight: 48, alignItems: "center" }}
        >
          <Text fontSize={16} numberOfLines={0} color={theme.primaryText} layout={{ flex: 1 }}>
            {origin}
          </Text>
          <Icon name="chevron.right" size={16} color={theme.chevron} />
        </Pressable>
      ))}
      {hosts?.length === 0 ? (
        <Button tone="text" compact label={m(msg("Try again"))} onPress={onRetry} />
      ) : null}
    </View>
  );
}

function registerPairing(
  pairingUrl: string,
  expectedEnvironmentId: EnvironmentId | undefined,
  signal?: AbortSignal,
) {
  const options = signal ? { signal, reportFailure: false, reportDefect: false } : undefined;
  return expectedEnvironmentId === undefined
    ? runAtomCommand(appAtomRegistry, connectPairingUrl, pairingUrl, options)
    : runAtomCommand(
        appAtomRegistry,
        connectExpectedPairingUrl,
        { pairingUrl, expectedEnvironmentId },
        options,
      );
}

function TailscaleActions(props: {
  readonly routeFor: EnvironmentId | undefined;
  readonly origin: string;
  readonly accountOrigin: string | null;
  readonly confirmed: boolean;
  readonly onPaired: () => void;
  readonly disabled: boolean;
  readonly hasCode: boolean;
  readonly onConnect: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const [check, setCheck] = useState<
    "checking" | "reachable" | "unreachable" | "pairing" | "failed" | null
  >(null);
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => request.current?.abort(), []);
  const pairWithAccount = async () => {
    const origin = props.accountOrigin;
    if (!origin || request.current || props.disabled || check === "checking") return;
    dismissKeyboard();
    const controller = new AbortController();
    request.current = controller;
    const active = () =>
      !controller.signal.aborted && navigation.isFocused() && currentAppState() === "active";
    const submit = async () => {
      if (!props.confirmed && !(await confirmPairingAddress(origin))) return;
      if (!active()) return;
      setCheck("pairing");
      const code = await requestTailscalePairing(origin, controller.signal);
      const result =
        code && active()
          ? await registerPairing(buildPairingUrl(origin, code), props.routeFor, controller.signal)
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
    <View layout={{ gap: 8 }}>
      {check === "failed" ? (
        <Text
          fontSize={14}
          lineHeight={20}
          numberOfLines={0}
          color={theme.danger}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {m(
            msg`Couldn’t pair. Check that both devices use the same ${{ product: "Tailscale" }} account or use a pairing link.`,
          )}
        </Text>
      ) : check === "reachable" || check === "unreachable" ? (
        <Text
          fontSize={14}
          lineHeight={20}
          numberOfLines={0}
          color={theme.secondary}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          {check === "reachable"
            ? m(msg`${{ product: "AK Code" }} answered at this address.`)
            : m(
                msg`Couldn’t verify this computer. Check the address and ${{ product: "Tailscale" }} on both devices.`,
              )}
        </Text>
      ) : null}
      {props.accountOrigin ? (
        <Button
          fullWidth
          tone="primary"
          disabled={props.disabled || check === "checking" || check === "pairing"}
          label={
            check === "pairing"
              ? m(msg({ context: "connection status" })`Connecting`)
              : m(msg`Pair with my ${{ product: "Tailscale" }} account`)
          }
          onPress={() => void pairWithAccount()}
        />
      ) : null}
      <View layout={{ flexDirection: "row", gap: 8 }}>
        <View layout={{ flex: 1 }}>
          <Button
            fullWidth
            disabled={props.disabled || check === "checking" || check === "pairing"}
            label={
              check === null
                ? m(msg("Check address"))
                : check === "checking"
                  ? m(msg("Checking…"))
                  : m(msg("Check again"))
            }
            onPress={() => void checkAddress()}
          />
        </View>
        {props.hasCode ? (
          <View layout={{ flex: 1 }}>
            <Button
              fullWidth
              tone="primary"
              disabled={props.disabled}
              label={m(msg("Connect"))}
              onPress={props.onConnect}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

function T3ConnectSection() {
  const theme = useTheme();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const cloud = [...presentations.values()].filter((presentation) =>
    hasRelayRoute(presentation.entry),
  );
  return (
    <View layout={{ gap: 8 }}>
      <Text fontSize={14} fontWeight="medium" color={theme.secondary} layout={{ paddingLeft: 16 }}>
        {m(msg("Or use the managed relay"))}
      </Text>
      <CloudEnvironmentRows connected={cloud} />
    </View>
  );
}
