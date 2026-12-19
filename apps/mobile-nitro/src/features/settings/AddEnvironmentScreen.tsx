import { useAtomValue } from "@effect/atom-react";
import { hasRelayRoute } from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import {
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
import { CloudEnvironmentRows } from "./EnvironmentRows.tsx";
import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing.ts";
import { openAccount } from "./T3ConnectProfilePage.tsx";

const SCAN_CARD_HEIGHT = 250;
const SCAN_RETICLE_SIZE = 150;
const SCAN_RETICLE_TOP = 36;
const SCAN_RETICLE_RADIUS = 28;

function firstError(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error
    ? (errorDisplayMessage(error, mNow) ?? error.message)
    : String(error);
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
  const routeFor = params?.routeFor;
  const linkedPairingUrl = params?.pairingUrl ?? "";
  const [activeRouteFor, setActiveRouteFor] = useState(routeFor);
  const [prefilledFrom, setPrefilledFrom] = useState(linkedPairingUrl);
  const [host, setHost] = useState(() => parsePairingUrl(linkedPairingUrl).host);
  const [code, setCode] = useState(() => parsePairingUrl(linkedPairingUrl).code);
  // Remounts the uncontrolled fields when a scan or a pasted link fills them.
  const [fieldsKey, setFieldsKey] = useState(0);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cameraGranted, setCameraGranted] = useState(() => cameraPermission() === "granted");
  const signedIn = useAtomValue(cloudAccountAtom) !== null;
  const loaded = useAtomValue(cloudAccountLoadedAtom);
  const showSignIn = !signedIn && params?.mode !== "direct" && routeFor === undefined;
  const signInFirst = showSignIn && !linkedPairingUrl;
  // Wait for a tap when sign-in comes first, and park the camera after a good scan.
  const [scannerPaused, setScannerPaused] = useState(signInFirst);
  const connectDisabled = connecting || host.trim() === "";

  const fill = (next: { readonly host: string; readonly code: string }) => {
    setHost(next.host);
    setCode(next.code);
    setFieldsKey((key) => key + 1);
  };
  // Reset when a reused route switches targets; a second link over the same target refills it.
  if (routeFor !== activeRouteFor) {
    setActiveRouteFor(routeFor);
    setPrefilledFrom(linkedPairingUrl);
    fill(parsePairingUrl(linkedPairingUrl));
    setScannerPaused(signInFirst);
    setError(null);
  } else if (linkedPairingUrl !== prefilledFrom) {
    setPrefilledFrom(linkedPairingUrl);
    if (linkedPairingUrl !== "") {
      fill(parsePairingUrl(linkedPairingUrl));
      setError(null);
    }
  }

  const onHostChange = (value: string) => {
    // Split a pasted link only: refilling remounts the fields, which would end typing mid-link.
    const pasted = value.length - host.length > 1;
    const pairing = parsePairingUrl(value);
    if (pasted && pairing.code) fill(pairing);
    else setHost(value);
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
    try {
      fill(parsePairingUrl(extractPairingUrlFromQrPayload(data)));
      setScannerPaused(true);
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
    const pending =
      routeFor === undefined
        ? runAtomCommand(appAtomRegistry, connectPairingUrl, pairingUrl)
        : runAtomCommand(appAtomRegistry, connectExpectedPairingUrl, {
            pairingUrl,
            expectedEnvironmentId: routeFor,
          });
    void pending.then((result) => {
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
  const light = theme.appearance === "light";
  const overlay = light ? "rgba(0, 0, 0, 0.7)" : "rgba(255, 255, 255, 0.8)";

  const scanHint = m(msg`On desktop, open Sharing & access or run ${{ command: "t3 pair" }}.`);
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
        actions={{
          items: [
            {
              id: "add",
              title: connecting
                ? m(msg({ context: "connection status" })`Connecting`)
                : routeFor !== undefined
                  ? m(msg("Add route"))
                  : m(msg("Add environment")),
              systemImage: "checkmark",
            },
          ],
          onSelect: submit,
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
        {signInFirst ? signIn : null}
        {signInFirst && !cameraActive ? (
          <GroupedSection key="scan">
            <GroupedRow
              icon="qrcode.viewfinder"
              title={m(msg("Scan QR code"))}
              subtitle={scanHint}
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
            {m(msg("Or enter the address and code"))}
          </Text>
          <View
            layout={{ overflow: "hidden", borderWidth: 1 }}
            style={{
              background: theme.groupedCard,
              borderColor: error === null ? theme.screenClear : theme.danger,
              cornerRadius: 26,
            }}
          >
            <PairingInputRow
              key={`host:${fieldsKey}`}
              label={m(msg("Address"))}
              placeholder="192.168.1.100:3773"
              defaultValue={host}
              onChange={onHostChange}
            />
            <View layout={{ height: 1, marginLeft: 16 }} style={{ background: theme.separator }} />
            <PairingInputRow
              key={`code:${fieldsKey}`}
              label={m(msg({ context: "pairing code field" })`Code`)}
              placeholder={m(msg("Pairing code"))}
              defaultValue={code}
              onChange={(value) => {
                setCode(value);
                setError(null);
              }}
            />
          </View>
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
        </View>

        {signedIn && routeFor === undefined ? <T3ConnectSection key="connect" /> : null}
        {!signInFirst ? signIn : null}
      </ScrollPage>
    </View>
  );
}

function PairingInputRow(props: {
  readonly label: string;
  readonly placeholder: string;
  readonly defaultValue: string;
  readonly onChange: (value: string) => void;
}) {
  const theme = useTheme();
  return (
    <View
      layout={{
        minHeight: 48,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 16,
        paddingRight: 16,
      }}
    >
      <Text fontSize={16} color={theme.secondary} layout={{ width: 80 }}>
        {props.label}
      </Text>
      <TextInput
        defaultValue={props.defaultValue}
        placeholder={props.placeholder}
        onTextChanged={(change) => props.onChange(change.text)}
        layout={{ flex: 1, height: 48 }}
      />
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
      <CloudEnvironmentRows connected={cloud} showHeader={false} />
    </View>
  );
}
