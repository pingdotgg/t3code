import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ProviderAuthState,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, isAndroidTestPlatform, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  isAndroidTestPlatform: process.env.T3_MOBILE_TEST_PLATFORM === "android",
  mocks: {
    authState: null as ProviderAuthState | null,
    authError: null as string | null,
    providers: [] as ServerProvider[],
    logout: vi.fn(),
    announceForAccessibility: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: {
    announceForAccessibility: mocks.announceForAccessibility,
  },
  Platform: { OS: isAndroidTestPlatform ? "android" : "ios" },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: Children,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
  TextInput: () => null,
  useWindowDimensions: () => ({ fontScale: 1, width: 390, height: 844 }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    if (atom === "providersByEnvironmentAtom") {
      return new Map([["env-1", mocks.providers]]);
    }
    return true;
  },
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    providersByEnvironmentAtom: "providersByEnvironmentAtom",
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: mocks.authState,
    error: mocks.authError,
  }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    providerAuthState: (target: unknown) => target,
    startProviderAuth: "startProviderAuth",
    respondProviderAuth: "respondProviderAuth",
    completeProviderAuth: "completeProviderAuth",
    cancelProviderAuth: "cancelProviderAuth",
    logoutProviderAuth: "logoutProviderAuth",
    removeProviderAuthMethod: {
      permissionAtom: () => "removeProviderAuthMethodPermission",
    },
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentsWithScope: (_targets: unknown, scope: unknown) =>
    scope === AuthProvidersManageScope ? new Set(["env-1"]) : new Set(),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === "logoutProviderAuth" ? mocks.logout : async () => AsyncResult.success(undefined),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (
    _title: string,
    _message: string,
    buttons: Array<{ text: string; onPress?: () => void }>,
  ) => buttons.find((button) => button.text === "Sign out")?.onPress?.(),
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/GlassSurface", () => ({ GlassSurface: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({
    children,
    accessibilityLiveRegion,
  }: {
    children?: ReactNode;
    accessibilityLiveRegion?: "none" | "polite" | "assertive";
  }) => (
    <span aria-live={accessibilityLiveRegion === "none" ? "off" : accessibilityLiveRegion}>
      {children}
    </span>
  ),
}));
vi.mock("../../components/ui/ControlPill", () => ({
  ControlPill: ({
    label,
    onPress,
    accessibilityLabel,
  }: {
    label?: string;
    onPress?: () => void;
    accessibilityLabel?: string;
  }) => (
    <button onClick={onPress} aria-label={accessibilityLabel}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    children,
    actions,
    onPressAction,
  }: {
    children?: ReactNode;
    actions: Array<{ id: string; title: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) => (
    <div>
      {children}
      {actions.map((action) => (
        <button
          key={action.id}
          onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/ListActionRow", () => ({ ListActionRow: () => null }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({ title: "Filter", icon: "line", items: [] }),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("./ClaudeAccounts", () => ({
  AddClaudeAccount: () => null,
  ClaudeAccount: () => null,
}));
vi.mock("./settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: [
      {
        environmentId: "env-1" as EnvironmentId,
        label: "Local",
        serverConfig: { managedPolicy: undefined },
      },
    ],
  }),
}));

import { SettingsProviderAccountsRouteScreen } from "./SettingsProviderAccountsRouteScreen";

const LOCAL_LOGOUT_WARNING =
  "Signed out locally. Remote revocation could not be confirmed. Disconnect the app in ChatGPT Settings.";

function makeCodexProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: "codex-1" as ProviderInstanceId,
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    installed: true,
    auth: {
      status: "unauthenticated",
      canLogout: true,
    },
    setup: {
      canAuthenticate: true,
    },
    ...overrides,
  } as ServerProvider;
}

function makeAuthState(overrides: Partial<ProviderAuthState> = {}): ProviderAuthState {
  return {
    instanceId: "codex-1" as ProviderInstanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    interaction: null,
    expiresAt: null,
    message: null,
    methods: [],
    ...overrides,
  } as ProviderAuthState;
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.authError = null;
  mocks.authState = null;
  mocks.providers = [makeCodexProvider()];
  mocks.logout.mockReset();
  mocks.logout.mockResolvedValue(AsyncResult.success(undefined));
  mocks.announceForAccessibility.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsProviderAccountsRouteScreen", () => {
  it("shows and announces the local sign-out warning once sign-out completes with unconfirmed revocation", async () => {
    mocks.providers = [
      makeCodexProvider({
        auth: { status: "authenticated", email: "user@example.com", canLogout: true },
      }),
    ];
    mocks.authState = makeAuthState({ phase: "idle", message: null });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));

    const signOutButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Sign out",
    );
    expect(signOutButton).toBeDefined();

    await act(async () => {
      signOutButton!.click();
    });
    expect(mocks.logout).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: { instanceId: "codex-1" },
    });

    // The auth flow publishes the idle warning before the provider snapshot flips to unauthenticated.
    mocks.authState = makeAuthState({ phase: "idle", message: LOCAL_LOGOUT_WARNING });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));
    expect(container.textContent).not.toContain(LOCAL_LOGOUT_WARNING);
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();

    // Once the refreshed provider snapshot reports unauthenticated, the warning renders and announces.
    mocks.providers = [makeCodexProvider({ auth: { status: "unauthenticated", canLogout: true } })];
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));

    expect(container.textContent).toContain("Not signed in");
    expect(container.textContent).toContain(LOCAL_LOGOUT_WARNING);
    expect(
      [...container.querySelectorAll('[aria-live="polite"]')].some(
        (node) => node.textContent === LOCAL_LOGOUT_WARNING,
      ),
    ).toBe(true);
    if (isAndroidTestPlatform) {
      expect(mocks.announceForAccessibility).not.toHaveBeenCalled();
    } else {
      expect(mocks.announceForAccessibility).toHaveBeenCalledWith(LOCAL_LOGOUT_WARNING);
    }
  });

  it("keeps ordinary successful sign-out quiet", () => {
    mocks.authState = makeAuthState({ phase: "idle", message: "Signed out." });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));

    expect(container.textContent).toContain("Not signed in");
    expect(container.textContent).not.toContain("Signed out.");
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();
  });

  it("keeps Not installed as the status while showing the local sign-out warning", () => {
    mocks.providers = [makeCodexProvider({ installed: false })];
    mocks.authState = makeAuthState({ phase: "idle", message: LOCAL_LOGOUT_WARNING });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));

    expect(container.textContent).toContain("Not installed");
    expect(container.textContent).toContain(LOCAL_LOGOUT_WARNING);
  });

  it("keeps Turned off as the status while showing the local sign-out warning", () => {
    mocks.providers = [makeCodexProvider({ enabled: false })];
    mocks.authState = makeAuthState({ phase: "idle", message: LOCAL_LOGOUT_WARNING });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));

    expect(container.textContent).toContain("Turned off");
    expect(container.textContent).toContain(LOCAL_LOGOUT_WARNING);
  });

  it("hides a stale local sign-out warning once the provider is signed in again", () => {
    mocks.providers = [
      makeCodexProvider({
        auth: { status: "authenticated", canLogout: true },
      }),
    ];
    mocks.authState = makeAuthState({ phase: "idle", message: LOCAL_LOGOUT_WARNING });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));

    expect(container.textContent).toContain("Signed in");
    expect(container.textContent).not.toContain(LOCAL_LOGOUT_WARNING);
    expect(mocks.announceForAccessibility).not.toHaveBeenCalled();
  });
});
