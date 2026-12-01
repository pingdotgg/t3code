import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AsyncResult } from "effect/reactivity";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    changePairingUrl: vi.fn(),
    leavePage: vi.fn(),
    scan: null as ((event: { data: string }) => void) | null,
    submit: null as (() => void) | null,
    cameraAllowed: false,
    descriptorAvailable: true,
    descriptorListeners: new Set<() => void>(),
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
  useIsFocused: () => true,
  useNavigation: () => ({
    isFocused: () => true,
    canGoBack: () => true,
    goBack: vi.fn(),
    dispatch: vi.fn(),
  }),
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("../../connection/onboarding", () => ({
  pairingHostDescriptor: (host: string | null) => ({ pairingHost: host }),
}));
function subscribeDescriptor(listener: () => void) {
  harness.descriptorListeners.add(listener);
  return () => {
    harness.descriptorListeners.delete(listener);
  };
}

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { pairingHost?: string | null } | null) => {
    const available = useSyncExternalStore(subscribeDescriptor, () => harness.descriptorAvailable);
    if (atom === null || !("pairingHost" in atom)) return null;
    if (!available) return AsyncResult.initial();
    const host = atom.pairingHost;
    const route = host?.split("/e/")[1];
    return AsyncResult.success(
      host
        ? { environmentId: `environment-${route ?? "root"}`, label: `Host ${route ?? "root"}` }
        : null,
    );
  },
}));
vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));
vi.mock("expo-camera", () => ({
  CameraView: ({ onBarcodeScanned }: { onBarcodeScanned: (event: { data: string }) => void }) => {
    harness.scan = onBarcodeScanned;
    return null;
  },
  useCameraPermissions: () => [{ granted: harness.cameraAllowed }, vi.fn()],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: vi.fn(async () => {}),
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("../../components/ui/ListRow", () => ({ ListRow: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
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
    actions,
    children,
  }: {
    actions: readonly { onPress: () => void }[];
    children: ReactNode;
  }) => {
    harness.submit = actions[0]?.onPress ?? null;
    return <>{children}</>;
  },
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: harness.leavePage,
  openSettings: vi.fn(),
}));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("./CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));
vi.mock("./environmentSections", () => ({
  splitEnvironmentSections: () => ({ connectedCloudEnvironments: [] }),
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
    onChangeConnectionPairingUrl: harness.changePairingUrl,
    onConnectPress: harness.connectPress,
    onSetEnvironmentEnabled: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
  }),
}));

import { ConnectionsNewRouteScreen, PairingAppLinkRouteScreen } from "./ConnectionsNewRouteScreen";
import {
  PAIRING_APP_LINK_ROUTE,
  parsePairingAppLinkNavigation,
  trackPairingAppLinkNavigation,
} from "./pairingAppLink";
import type { NavigationState } from "@react-navigation/native";

function routeForInvite(code: string, base = "https://connect.example.com:8443") {
  const query = new URLSearchParams({
    pairingUrl: `${base}/pair#token=${code}`,
  });
  const { state } = parsePairingAppLinkNavigation(`pair?${query}`, () => ({
    routes: [{ name: PAIRING_APP_LINK_ROUTE }],
  }));
  return {
    params: state?.routes[0]?.params as { readonly invitationId: number } | undefined,
  };
}

function trackRoute(name: string, params?: object) {
  const state: NavigationState = {
    stale: false,
    key: "root",
    index: 0,
    routeNames: ["Home", PAIRING_APP_LINK_ROUTE],
    routes: [{ name, key: name, params }],
    type: "stack",
  };
  trackPairingAppLinkNavigation(state);
}

it("reviews the linked destination without starting or saving a pairing until confirmed", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__DEV__", false);
  harness.connectPress.mockClear();
  harness.changePairingUrl.mockClear();
  harness.connectPress.mockResolvedValueOnce({ ok: true, error: null });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<PairingAppLinkRouteScreen route={{ params: undefined }} />));
    expect(container.textContent).toContain("Invalid pairing link.");
    await act(async () => harness.submit?.());
    expect(harness.connectPress).not.toHaveBeenCalled();

    const forged = {
      invitationId: 0,
      host: "https://ignored.invalid",
      pairingUrl: "https://another.invalid/#token=fixture-only",
    };
    act(() => root.render(<PairingAppLinkRouteScreen route={{ params: forged }} />));
    expect(container.textContent).toContain("Invalid pairing link.");
    expect(container.textContent).not.toContain(forged.host);
    await act(async () => harness.submit?.());
    expect(harness.connectPress).not.toHaveBeenCalled();

    const base = "https://connect.example.com:8443/e/desk";
    const route = routeForInvite("fixture-only", base);
    harness.descriptorAvailable = false;
    act(() => root.render(<PairingAppLinkRouteScreen route={route} />));
    await act(async () => harness.submit?.());
    expect(harness.connectPress).not.toHaveBeenCalled();
    act(() => {
      harness.descriptorAvailable = true;
      harness.descriptorListeners.forEach((listener) => listener());
    });
    expect(container.textContent).toContain(base);
    expect(container.textContent).toContain("Host desk");
    expect(container.textContent).not.toContain("fixture-only");
    expect(harness.connectPress).not.toHaveBeenCalled();
    expect(harness.changePairingUrl).not.toHaveBeenCalled();

    await act(async () => harness.submit?.());
    expect(harness.connectPress).toHaveBeenCalledExactlyOnceWith(
      `${base}#token=fixture-only`,
      undefined,
      "environment-desk",
    );
    expect(harness.changePairingUrl).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    harness.submit = null;
    vi.unstubAllGlobals();
  }
});

it("discards an unconfirmed invitation when the user backs out", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  harness.connectPress.mockClear();
  harness.changePairingUrl.mockClear();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    const route = routeForInvite("cancelled");
    trackRoute(PAIRING_APP_LINK_ROUTE, route.params);
    act(() => root.render(<PairingAppLinkRouteScreen route={route} />));
    const abandonedSubmit = harness.submit;

    trackRoute("Home");
    await act(async () => abandonedSubmit?.());
    expect(harness.connectPress).not.toHaveBeenCalled();
    expect(harness.changePairingUrl).not.toHaveBeenCalled();

    act(() => root.render(<PairingAppLinkRouteScreen route={{ params: undefined }} />));
    act(() => root.render(<PairingAppLinkRouteScreen route={route} />));
    expect(container.textContent).toContain("Invalid pairing link.");
  } finally {
    act(() => root.unmount());
    harness.submit = null;
    vi.unstubAllGlobals();
  }
});

it.each([
  { ok: true, error: null },
  { ok: false, error: "Earlier confirmation failed." },
])(
  "does not apply an older result to a new invitation on the same host (success=$ok)",
  async (olderResult) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    harness.connectPress.mockClear();
    harness.leavePage.mockClear();
    const oldPairing = Promise.withResolvers<{ ok: boolean; error: string | null }>();
    const newPairing = Promise.withResolvers<{ ok: boolean; error: string | null }>();
    harness.connectPress
      .mockReturnValueOnce(oldPairing.promise)
      .mockReturnValueOnce(newPairing.promise);
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      const old = routeForInvite("older-fixture");
      act(() => root.render(<PairingAppLinkRouteScreen route={old} />));
      act(() => harness.submit?.());
      expect(harness.connectPress).toHaveBeenCalledTimes(1);

      const latest = routeForInvite("newer-fixture");
      act(() => root.render(<PairingAppLinkRouteScreen route={latest} />));
      act(() => harness.submit?.());
      expect(harness.connectPress).toHaveBeenNthCalledWith(
        2,
        "https://connect.example.com:8443/#token=newer-fixture",
        undefined,
        "environment-root",
      );

      await act(async () => oldPairing.resolve(olderResult));
      expect(harness.leavePage).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Earlier confirmation failed.");

      await act(async () => newPairing.resolve({ ok: true, error: null }));
      expect(harness.leavePage).toHaveBeenCalledTimes(1);
    } finally {
      act(() => root.unmount());
      harness.submit = null;
      vi.unstubAllGlobals();
    }
  },
);

it("does not show another feature's error as a pairing failure", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.pendingConnectionError = "Could not send the message.";
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));

  expect(container.textContent).not.toContain("Could not send the message.");
  expect(container.textContent).toContain(
    "Connect over your local network, tailnet, or a Y3 Connect gateway.",
  );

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

    enter(address, "https://connect.example.com/e/desk/pair#token=desk-code");
    expect(code.value).toBe("desk-code");
    enter(address, "https://connect.example.com/e/studio");
    expect(code.value).toBe("");
    enter(address, "https://connect.example.com/e/studio/../pair#token=bad");
    expect(container.textContent).toContain("Invalid pairing link.");
  } finally {
    act(() => root.unmount());
  }
});

it("fills the native form from a Y3 Connect QR and submits the public gateway for pairing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__DEV__", false);
  harness.cameraAllowed = true;
  harness.connectPress.mockResolvedValueOnce({ ok: true, error: null });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    const address = "https://connect.example.com/e/desk";
    const code = "one-time-pairing-code";
    const data = `${address}/pair#token=${code}`;
    act(() => harness.scan?.({ data }));
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Address"]')?.value).toBe(
      address,
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Code"]')?.value).toBe(code);
    expect(container.textContent).toContain("Host desk");
    await act(async () => harness.submit?.());
    expect(harness.connectPress).toHaveBeenLastCalledWith(
      `${address}#token=${code}`,
      undefined,
      "environment-desk",
    );
  } finally {
    act(() => root.unmount());
    harness.cameraAllowed = false;
    harness.scan = null;
    harness.submit = null;
    vi.unstubAllGlobals();
  }
});
