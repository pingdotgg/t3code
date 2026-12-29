import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  harness: {
    // The app-wide error slot other features (composer sends, branch refreshes) write to.
    pendingConnectionError: null as string | null,
    connectPress: vi.fn(),
    cameraPermission: null as { readonly granted: boolean; readonly canAskAgain: boolean } | null,
    requestCameraPermission: vi.fn(async () => ({ granted: false, canAskAgain: true })),
    isFocused: true,
    navigation: {
      canGoBack: () => true,
      goBack: vi.fn(),
      dispatch: vi.fn(),
      isFocused: () => harness.isFocused,
    },
    leaveSettingsPage: vi.fn(),
    haptics: vi.fn(async () => {}),
  },
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  View: Children,
  Pressable: ({
    accessibilityLabel,
    disabled,
    onPress,
    children,
  }: {
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
    children?: ReactNode;
  }) => (
    <button type="button" aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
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
  CameraView: ({ active }: { readonly active?: boolean }) => (
    <div data-testid="camera-view" data-active={String(Boolean(active))} />
  ),
  useCameraPermissions: () => [harness.cameraPermission, harness.requestCameraPermission],
}));
vi.mock("expo-haptics", () => ({
  notificationAsync: harness.haptics,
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
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("../layout/account-presentation", () => ({ openAccount: vi.fn() }));
vi.mock("./CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));
vi.mock("./environmentSections", () => ({
  splitEnvironmentSections: () => ({ connectedCloudEnvironments: [] }),
}));
vi.mock("./devAutoConnect", () => ({
  autoConnectReport: () => ({ connecting: false, error: null }),
  devAutoConnectAttemptAtom: {},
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

    enter(code, "https://host.example.ts.net:8443/pair#token=other-pairing-code");
    expect(address.value).toBe("https://host.example.ts.net:8443");
    expect(code.value).toBe("other-pairing-code");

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

it("prefills Address and Code from a pairing link in release builds without connecting until confirmed", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  let resolveConnect:
    | ((outcome: { readonly ok: boolean; readonly error: string | null }) => void)
    | undefined;
  harness.connectPress.mockReset();
  harness.connectPress.mockImplementation(
    () =>
      new Promise<{ readonly ok: boolean; readonly error: string | null }>((resolve) => {
        resolveConnect = resolve;
      }),
  );
  harness.leaveSettingsPage.mockReset();
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    const pairingUrl = "https://host.example.ts.net/pair#token=secret-code";
    act(() =>
      root.render(<ConnectionsNewRouteScreen route={{ params: { pairingUrl, mode: "direct" } }} />),
    );
    const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
    const code = container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!;
    const submit = container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!;

    expect(address.value).toBe("https://host.example.ts.net");
    expect(code.value).toBe("secret-code");
    expect(submit.disabled).toBe(false);
    expect(harness.connectPress).not.toHaveBeenCalled();

    // Editing the form while idle and re-delivering the same link refills the original values.
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        code,
        "edited-code",
      );
      code.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(code.value).toBe("edited-code");
    act(() =>
      root.render(
        <ConnectionsNewRouteScreen
          route={{ params: { pairingUrl, mode: "direct", linkNonce: 1 } }}
        />,
      ),
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!.value).toBe(
      "secret-code",
    );

    // A repeated delivery of the same link during an in-flight submit must wait until the
    // submit settles, then restore the link values while preserving the settled error.
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        address,
        "https://other.example.ts.net",
      );
      address.dispatchEvent(new Event("input", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        code,
        "edited-code",
      );
      code.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      submit.click();
    });
    expect(submit.disabled).toBe(true);
    expect(harness.connectPress).toHaveBeenLastCalledWith(
      "https://other.example.ts.net/#token=edited-code",
      undefined,
    );
    act(() =>
      root.render(
        <ConnectionsNewRouteScreen
          route={{ params: { pairingUrl, mode: "direct", linkNonce: 2 } }}
        />,
      ),
    );
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!.disabled,
    ).toBe(true);
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.value).toBe(
      "https://other.example.ts.net",
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!.value).toBe(
      "edited-code",
    );

    await act(async () => {
      resolveConnect?.({ ok: false, error: "Connection refused" });
    });
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!.disabled,
    ).toBe(false);
    expect(harness.leaveSettingsPage).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.value).toBe(
      "https://host.example.ts.net",
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!.value).toBe(
      "secret-code",
    );
    expect(container.textContent).toContain("Connection refused");

    // A later idle delivery clears the stale failure error.
    act(() =>
      root.render(
        <ConnectionsNewRouteScreen
          route={{ params: { pairingUrl, mode: "direct", linkNonce: 3 } }}
        />,
      ),
    );
    expect(container.textContent).not.toContain("Connection refused");

    // A repeated delivery during a succeeding submit must not hide its navigation outcome.
    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!.click();
    });
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!.disabled,
    ).toBe(true);
    expect(harness.connectPress).toHaveBeenLastCalledWith(
      "https://host.example.ts.net/#token=secret-code",
      undefined,
    );
    act(() =>
      root.render(
        <ConnectionsNewRouteScreen
          route={{ params: { pairingUrl, mode: "direct", linkNonce: 4 } }}
        />,
      ),
    );
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="submit"]')!.disabled,
    ).toBe(true);

    await act(async () => {
      resolveConnect?.({ ok: true, error: null });
    });
    expect(harness.leaveSettingsPage).toHaveBeenCalledTimes(1);

    // Repeated query keys arrive as arrays from React Navigation and must not throw.
    act(() =>
      root.render(
        <ConnectionsNewRouteScreen
          route={{
            params: {
              pairingUrl: ["https://a.example/pair#token=1", "https://b.example/pair#token=2"],
            } as unknown as { readonly pairingUrl?: string },
          }}
        />,
      ),
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.value).toBe(
      "",
    );
  } finally {
    act(() => root.unmount());
  }
});

it("keeps the QR scanner paused when a pairing link opens or refills the form until tapped", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("__DEV__", false);
  harness.cameraPermission = { granted: true, canAskAgain: true };
  harness.requestCameraPermission.mockReset();
  harness.requestCameraPermission.mockResolvedValue({ granted: true, canAskAgain: true });
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    // Manual open without a link starts the camera when permission is granted.
    act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
    expect(container.querySelector('[data-testid="camera-view"]')).not.toBeNull();

    // Opening via a pairing link keeps the camera paused so a visible QR code cannot replace it.
    act(() =>
      root.render(
        <ConnectionsNewRouteScreen
          route={{
            params: {
              pairingUrl: "https://first.example.ts.net/pair#token=first-code",
              mode: "direct",
              linkNonce: 1,
            },
          }}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="camera-view"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.value).toBe(
      "https://first.example.ts.net",
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!.value).toBe(
      "first-code",
    );

    // Explicit "Tap to scan" resumes the scanner.
    const scanButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Scan QR code"]',
    )!;
    await act(async () => {
      scanButton.click();
    });
    expect(harness.requestCameraPermission).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="camera-view"]')).not.toBeNull();

    // A subsequent link delivery refills the form and parks the scanner again.
    act(() =>
      root.render(
        <ConnectionsNewRouteScreen
          route={{
            params: {
              pairingUrl: "https://first.example.ts.net/pair#token=first-code",
              mode: "direct",
              linkNonce: 2,
            },
          }}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="camera-view"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.value).toBe(
      "https://first.example.ts.net",
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!.value).toBe(
      "first-code",
    );
  } finally {
    harness.cameraPermission = null;
    act(() => root.unmount());
  }
});
