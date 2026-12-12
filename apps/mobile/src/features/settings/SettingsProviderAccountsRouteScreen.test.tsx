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

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    authState: null as ProviderAuthState | null,
    providers: [] as ServerProvider[],
    announcements: [] as string[],
  },
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: {
    announceForAccessibility: (message: string) => {
      mocks.announcements.push(message);
    },
  },
  Platform: { OS: "ios" },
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
    error: null,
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
  useAtomCommand: () => async () => AsyncResult.success(undefined),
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
  mocks.authState = null;
  mocks.providers = [makeCodexProvider()];
  mocks.announcements = [];
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsProviderAccountsRouteScreen", () => {
  it("shows the local sign-out warning beside the signed-out status", () => {
    mocks.authState = makeAuthState({ message: LOCAL_LOGOUT_WARNING });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));

    expect(container.textContent).toContain("Not signed in");
    expect(container.textContent).toContain(LOCAL_LOGOUT_WARNING);
    // The warning is the reason to revisit ChatGPT Settings, so it has to reach
    // VoiceOver (an explicit announcement) and TalkBack (a live region).
    expect(mocks.announcements).toContain(LOCAL_LOGOUT_WARNING);
    expect(
      [...container.querySelectorAll('[aria-live="polite"]')].map((node) => node.textContent),
    ).toContain(LOCAL_LOGOUT_WARNING);
  });

  it("keeps ordinary successful sign-out quiet", () => {
    mocks.authState = makeAuthState({ message: "Signed out." });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));

    expect(container.textContent).toContain("Not signed in");
    expect(container.textContent).not.toContain("Signed out.");
    expect(mocks.announcements).toEqual([]);
  });

  it("hides a stale local sign-out warning once the provider is signed in again", () => {
    mocks.providers = [makeCodexProvider({ auth: { status: "authenticated", canLogout: true } })];
    mocks.authState = makeAuthState({ message: LOCAL_LOGOUT_WARNING });
    act(() => root.render(<SettingsProviderAccountsRouteScreen />));

    expect(container.textContent).toContain("Signed in");
    expect(container.textContent).not.toContain(LOCAL_LOGOUT_WARNING);
  });
});
