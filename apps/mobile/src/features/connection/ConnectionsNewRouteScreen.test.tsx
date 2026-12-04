import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    cloudConfigured: false,
    connectPress: vi.fn(),
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: vi.fn(),
    haptics: vi.fn(async () => {}),
    alert: vi.fn(),
    lastBarcodeScan: null as ((result: { readonly data: string }) => void) | null,
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Pressable: Children,
  Linking: { openSettings: vi.fn() },
  StyleSheet: { absoluteFill: {} },
}));
vi.mock("react-native-svg", () => ({
  default: Children,
  Defs: Children,
  RadialGradient: Children,
  Rect: () => null,
  Stop: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: vi.fn() },
  useIsFocused: () => harness.isFocused,
  useNavigation: () => harness.navigation,
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));
vi.mock("expo-camera", () => ({
  CameraView: ({ onBarcodeScanned }: { onBarcodeScanned?: (result: { data: string }) => void }) => {
    harness.lastBarcodeScan = onBarcodeScanned ?? null;
    return null;
  },
  useCameraPermissions: () => [{ granted: true, canAskAgain: true }, vi.fn()],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: harness.alert }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    onChangeText,
  }: {
    accessibilityLabel: string;
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/FrostedCutout", () => ({ FrostedCutout: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ disabled?: boolean; onPress?: () => void }>;
  }) => (
    <>
      <button
        aria-label="submit"
        disabled={actions?.[0]?.disabled}
        onClick={actions?.[0]?.onPress}
      />
      {children}
    </>
  ),
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leaveSettingsPage,
  openSettings: vi.fn(),
}));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => harness.cloudConfigured }));
vi.mock("./T3ConnectComputerPicker", () => ({
  T3ConnectComputerPicker: ({ onAdvanced }: { onAdvanced: () => void }) => (
    <div>
      <span>T3 Connect First</span>
      <button type="button" onClick={onAdvanced}>
        Advanced
      </button>
    </div>
  ),
}));
vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
  pairingLinksAllowed: () => __DEV__,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  setPendingConnectionError: (message: string | null) => {
    harness.pendingConnectionError = message;
  },
  useRemoteConnections: () => ({
    connectionPairingUrl: "",
    connectedEnvironments: [],
    pairingConnectionError: harness.pendingConnectionError,
    onChangeConnectionPairingUrl: vi.fn(),
    onConnectPress: harness.connectPress,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { ConnectionsNewRouteScreen } from "./ConnectionsNewRouteScreen";

it("does not show another feature's error as a pairing failure", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = "Could not send the message.";
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));

  expect(container.textContent).not.toContain("Could not send the message.");
  expect(container.textContent).toContain("For machines on your local network or tailnet.");

  act(() => root.unmount());
  // Leaving the form must not wipe an error that belongs to another screen.
  expect(harness.pendingConnectionError).toBe("Could not send the message.");
});

it("splits a pasted pairing link and preserves the code during address edits", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = null;
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    const enter = (input: HTMLInputElement, value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    enter(code, "manual-code");
    enter(address, "  http://100.82.53.91:3773/pair#token=test-pairing-code\n");
    expect(address.value).toBe("http://100.82.53.91:3773");
    expect(code.value).toBe("test-pairing-code");

    enter(code, "replacement-code");
    for (const value of ["", "100.82.53.92:3773", "http://100.82.53.92:3773/"]) {
      enter(address, value);
      expect(address.value).toBe(value);
      expect(code.value).toBe("replacement-code");
    }
  } finally {
    act(() => root.unmount());
  }
});

function mountForm() {
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
  const address = () => el.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
  const submit = () => el.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!;
  const setAddress = (v: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(address(), v);
      address().dispatchEvent(new Event("input", { bubbles: true }));
    });
  return { address, submit, setAddress, unmount: () => act(() => root.unmount()) };
}

it("keeps a reopened or unfocused form open when an earlier pairing succeeds", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  vi.clearAllMocks();
  harness.isFocused = true;

  type Outcome = { ok: boolean; error: string | null };
  const firstPairing = Promise.withResolvers<Outcome>();
  const blurredPairing = Promise.withResolvers<Outcome>();
  const finish = (d: PromiseWithResolvers<Outcome>) =>
    act(async () => {
      d.resolve({ ok: true, error: null });
      await d.promise;
    });
  harness.connectPress
    .mockReturnValueOnce(firstPairing.promise)
    .mockReturnValueOnce(blurredPairing.promise)
    .mockResolvedValueOnce({ ok: true, error: null });

  const first = mountForm();
  let second: ReturnType<typeof mountForm> | undefined;
  try {
    first.setAddress("http://100.82.53.91:3773");
    act(() => first.submit().click());
    first.unmount();

    second = mountForm();
    second.setAddress("http://100.82.53.92:3773");
    await finish(firstPairing);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(harness.navigation.dispatch).not.toHaveBeenCalled();
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(second.address().value).toBe("http://100.82.53.92:3773");

    act(() => second!.submit().click());
    harness.isFocused = false;
    await finish(blurredPairing);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(harness.haptics).not.toHaveBeenCalled();
    expect(second.submit().disabled).toBe(false);

    harness.isFocused = true;
    await act(async () => second!.submit().click());
    expect(harness.haptics).toHaveBeenCalledWith("success");
    expect(harness.leaveSettingsPage).toHaveBeenCalledWith(
      harness.navigation,
      false,
      "SettingsEnvironments",
    );
  } finally {
    first.unmount();
    second?.unmount();
  }
});

it("leads with T3 Connect when cloud is configured and switches to direct pairing on Advanced", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.cloudConfigured = true;
  const el = document.createElement("div");
  const root = createRoot(el);
  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    expect(el.textContent).toContain("T3 Connect First");
    expect(el.querySelector('input[aria-label="Address"]')).toBeNull();

    const advancedBtn = [...el.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Advanced",
    )!;
    act(() => advancedBtn.click());
    expect(el.querySelector('input[aria-label="Address"]')).not.toBeNull();

    // Scanning the store download QR must warn and leave the address unchanged.
    const address = el.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        address,
        "192.168.1.50:3773",
      );
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });
    harness.alert.mockClear();
    harness.haptics.mockClear();
    vi.useFakeTimers();
    try {
      act(() => {
        harness.lastBarcodeScan?.({ data: "https://t3.codes/mobile" });
      });
      expect(address.value).toBe("192.168.1.50:3773");
      expect(harness.alert).toHaveBeenCalledWith(
        "You already have the app",
        "You already have the app. Sign in to T3 Connect or scan a pairing QR.",
        expect.any(Array),
        expect.objectContaining({ cancelable: true, onDismiss: expect.any(Function) }),
      );

      // Holding the camera on the QR while the warning is open must not trigger repeated alerts or haptics.
      vi.advanceTimersByTime(5_000);
      act(() => {
        harness.lastBarcodeScan?.({ data: "https://t3.codes/mobile" });
      });
      expect(harness.alert).toHaveBeenCalledTimes(1);
      expect(harness.haptics).toHaveBeenCalledTimes(1);

      // Choosing Keep scanning unlocks the scanner for subsequent scans.
      const buttons = harness.alert.mock.calls[0]?.[2] as ReadonlyArray<{
        readonly text?: string;
        readonly onPress?: () => void;
      }>;
      const keepScanning = buttons.find((item) => item.text === "Keep scanning");
      expect(keepScanning?.onPress).toBeDefined();
      act(() => {
        keepScanning!.onPress!();
      });
      act(() => {
        harness.lastBarcodeScan?.({ data: "https://t3.codes/mobile" });
      });
      expect(harness.alert).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  } finally {
    harness.cloudConfigured = false;
    act(() => root.unmount());
  }
});

it("goes straight to direct pairing for Add route even when cloud is configured", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.cloudConfigured = true;
  const el = document.createElement("div");
  const root = createRoot(el);
  try {
    act(() =>
      root.render(<ConnectionsNewRouteScreen route={{ params: { routeFor: "env-1" as never } }} />),
    );
    expect(el.textContent).not.toContain("T3 Connect First");
    expect(el.querySelector('input[aria-label="Address"]')).not.toBeNull();
  } finally {
    harness.cloudConfigured = false;
    act(() => root.unmount());
  }
});
