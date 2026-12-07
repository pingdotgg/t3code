import {
  ConnectionOnboarding,
  EnvironmentRegistry,
  Connectivity,
  CredentialStore,
  ProfileStore,
  Wakeups,
  PullRequestRoutingPermissions,
} from "@t3tools/client-runtime/connection";
import { ClientCapabilities, Persistence } from "@t3tools/client-runtime/platform";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  AuthStandardClientScopes,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import { it as effectIt } from "@effect/vitest";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ConnectionDriver from "../../../../../packages/client-runtime/src/connection/driver";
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
    scan: undefined as undefined | ((result: { data: string }) => void),
    changePairingUrl: vi.fn(),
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
  useNavigation: () => ({ canGoBack: () => true, goBack: vi.fn(), dispatch: vi.fn() }),
  useRoute: () => ({ name: "ConnectionsNew" }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("@clerk/expo", () => ({ useAuth: () => ({ isLoaded: false, isSignedIn: false }) }));
vi.mock("expo-camera", () => ({
  CameraView: ({ onBarcodeScanned }: { onBarcodeScanned: (result: { data: string }) => void }) => {
    harness.scan = onBarcodeScanned;
    return null;
  },
  useCameraPermissions: () => [{ granted: true }, vi.fn()],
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
    children,
    actions,
  }: {
    children: ReactNode;
    actions: Array<{ accessibilityLabel: string; disabled: boolean; onPress: () => void }>;
  }) => (
    <>
      {actions.map((action) => (
        <button
          key={action.accessibilityLabel}
          aria-label={action.accessibilityLabel}
          disabled={action.disabled}
          onClick={action.onPress}
        />
      ))}
      {children}
    </>
  ),
}));
vi.mock("../settings/settings-navigation", () => ({
  leaveSettingsPage: vi.fn(),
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

// Keep native rendering and the hook seam mocked; exercise the screen's handlers,
// URL assembly, real pairing exchange, and real environment registry together.
effectIt.effect.each(
  ["t3codejp", "t3codejp-dev"].flatMap((scheme) =>
    ["qr", "paste"].map((entry) => ({ scheme, entry })),
  ),
)("registers an environment from $scheme through $entry", ({ scheme, entry }) =>
  Effect.gen(function* () {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("__DEV__", false);
    harness.pendingConnectionError = null;
    harness.scan = undefined;
    harness.changePairingUrl.mockClear();
    const calls: Array<{ url: string; body: string }> = [];
    const saved: Array<unknown> = [];
    const dependencies = Layer.mergeAll(
      Layer.succeed(ClientCapabilities.ClientPresentation, {
        metadata: { label: "Test mobile", deviceType: "mobile", os: "Test" },
      }),
      layerRemoteHttpClient((async (input, init = {}) => {
        const url = String(input);
        const body =
          init.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : String(init.body ?? "");
        calls.push({ url, body });
        if (url === "https://pairing.example.test/.well-known/t3/environment")
          return Response.json({
            environmentId: "paired-mobile",
            label: "Paired mobile",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0-test",
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            capabilities: { repositoryIdentity: true },
          });
        if (url === "https://pairing.example.test/oauth/token")
          return Response.json({
            access_token: "test-session",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: AuthStandardClientScopes.join(" "),
          });
        throw new Error(`Unexpected request: ${url}`);
      }) satisfies typeof fetch),
      Layer.mock(Persistence.ConnectionTargetStore)({
        list: Effect.succeed([]),
        listDisabled: Effect.succeed([]),
      }),
      Layer.mock(Persistence.ConnectionRegistrationStore)({
        register: (registration) =>
          Effect.sync(() => {
            saved.push(registration);
          }),
        setEnabled: () => Effect.void,
      }),
      Layer.mock(Persistence.EnvironmentCacheStore)({}),
      Layer.mock(Persistence.EnvironmentOwnedDataCleanup)({}),
      Layer.mock(PullRequestRoutingPermissions)({}),
      Layer.mock(ProfileStore.ConnectionProfileStore)({}),
      Layer.mock(CredentialStore.ConnectionCredentialStore)({
        get: () => Effect.succeedNone,
        put: () => Effect.void,
      }),
      Layer.mock(ClientCapabilities.SshEnvironmentGateway)({}),
      Layer.succeed(Connectivity.Connectivity, {
        status: Effect.succeed("online" as const),
        changes: Stream.never,
      }),
      Layer.mock(ConnectionDriver.ConnectionDriver)({ connect: () => Effect.never }),
      Layer.succeed(Wakeups.ConnectionWakeups, { changes: Stream.never }),
    );
    const services = yield* Layer.build(
      ConnectionOnboarding.layer.pipe(
        Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(dependencies))),
      ),
    );
    const onboarding = Context.get(services, ConnectionOnboarding.ConnectionOnboarding);
    const registry = Context.get(services, EnvironmentRegistry.EnvironmentRegistry);
    let submittedUrl: string | undefined;
    let finishSubmission: (() => void) | undefined;
    harness.connectPress.mockReset();
    harness.connectPress.mockImplementation((pairingUrl: string) => {
      submittedUrl = pairingUrl;
      return new Promise<{ ok: boolean; error: null }>((resolve) => {
        finishSubmission = () => resolve({ ok: true, error: null });
      });
    });
    const pairingUrl = "https://pairing.example.test/pair#token=screen-pairing-code";
    const wrapped = `${scheme}://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`;
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(<ConnectionsNewRouteScreen route={{ params: undefined }} />));
      if (entry === "qr") {
        expect(harness.scan).toBeTypeOf("function");
        act(() => harness.scan!({ data: wrapped }));
        expect(harness.changePairingUrl).toHaveBeenLastCalledWith(pairingUrl);
      } else {
        const address = container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
        act(() => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            address,
            wrapped,
          );
          address.dispatchEvent(new Event("input", { bubbles: true }));
        });
      }
      expect(container.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.value).toBe(
        "https://pairing.example.test",
      );
      expect(container.querySelector<HTMLInputElement>('input[aria-label="Code"]')!.value).toBe(
        "screen-pairing-code",
      );
      act(() =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Add environment"]')!.click(),
      );
      expect(submittedUrl).toBeDefined();
      yield* onboarding.registerPairing({ pairingUrl: submittedUrl! });
      yield* Effect.promise(() =>
        act(async () => {
          finishSubmission!();
        }),
      );
      expect(harness.connectPress).toHaveBeenCalledExactlyOnceWith(
        "https://pairing.example.test/#token=screen-pairing-code",
        undefined,
      );
      expect(calls.map(({ url }) => url)).toEqual([
        "https://pairing.example.test/.well-known/t3/environment",
        "https://pairing.example.test/oauth/token",
      ]);
      expect(new URLSearchParams(calls[1]!.body).get("subject_token")).toBe("screen-pairing-code");
      expect(saved).toMatchObject([
        { target: { environmentId: "paired-mobile" }, credential: { token: "test-session" } },
      ]);
      const entries = yield* SubscriptionRef.get(registry.entries);
      expect(entries.size).toBe(1);
      expect(entries.get(EnvironmentId.make("paired-mobile"))).toMatchObject({
        enabled: true,
        target: { label: "Paired mobile" },
      });
    } finally {
      act(() => root.unmount());
      harness.connectPress.mockReset();
    }
  }),
);
