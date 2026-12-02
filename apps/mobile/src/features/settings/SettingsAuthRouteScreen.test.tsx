import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { mocks, Children } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const initialAuthState = {
    isLoaded: true,
    isSignedIn: false,
    userId: null as string | null,
    discovery: null as {
      readonly passkeys_enabled: boolean;
      readonly providers_enabled: ReadonlyArray<"apple" | "github" | "google" | "oidc">;
    } | null,
    discoveryError: null as string | null,
    user: null as {
      readonly accountId: string;
      readonly email: string | null;
      readonly displayName: string | null;
      readonly avatarUrl: string | null;
      readonly linkedProviders: ReadonlyArray<string>;
      readonly passkeyCount: number;
    } | null,
  };
  let authState = initialAuthState;
  return {
    Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
    mocks: {
      goBack: vi.fn(),
      fetchDiscovery: vi.fn(async () => ({
        issuer: "https://relay.example.test",
        authorization_endpoint: "https://relay.example.test/oauth/authorize",
        token_endpoint: "https://relay.example.test/oauth/token",
        device_authorization_endpoint: "https://relay.example.test/oauth/device_authorization",
        jwks_uri: "https://relay.example.test/oauth/jwks.json",
        userinfo_endpoint: "https://relay.example.test/v1/auth/me",
        grant_types_supported: ["authorization_code", "refresh_token"],
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256" as const],
        dpop_signing_alg_values_supported: ["ES256" as const],
        token_endpoint_auth_methods_supported: ["none" as const],
        scopes_supported: ["openid", "profile", "email"],
        openconnect_version: "2" as const,
        passkeys_enabled: true,
        signup_mode: "open" as const,
        providers_enabled: ["apple", "github", "google"] as const,
        rp_id: "relay.example.test",
      })),
      signIn: vi.fn(async () => ({ status: "cancelled" as const })),
      signOut: vi.fn(async () => undefined),
      deleteAccount: vi.fn(async () => undefined),
      confirm: vi.fn(),
      alert: vi.fn(),
      subscribeAuthState: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getAuthState: () => authState,
      setAuthState: (patch: Partial<typeof initialAuthState>) => {
        authState = { ...authState, ...patch };
        for (const listener of listeners) listener();
      },
    },
  };
});

vi.mock("react-native", () => ({
  View: Children,
  ScrollView: Children,
  ActivityIndicator: () => <span>loading</span>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityRole,
    disabled,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    disabled?: boolean;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel}
      data-role={accessibilityRole}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: mocks.goBack }),
}));
vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(async () => undefined),
  notificationAsync: vi.fn(async () => undefined),
  ImpactFeedbackStyle: { Light: "light" },
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));
vi.mock("@tabler/icons-react-native/IconBrandApple", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconBrandGithub", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconBrandGoogle", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconChevronLeft", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconKey", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconLogout", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconShieldLock", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconTrash", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconUser", () => ({ default: () => null }));
vi.mock("@tabler/icons-react-native/IconWorld", () => ({ default: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Dialog", () => ({
  confirm: mocks.confirm,
  alert: mocks.alert,
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "dark" }),
}));
vi.mock("../cloud/publicConfig", () => ({
  hasCloudPublicConfig: () => true,
}));
vi.mock("../cloud/T3ConnectProfilePage", () => ({
  T3ConnectProfilePage: () => <div data-testid="t3-connect-page">T3ConnectProfilePage</div>,
}));
vi.mock("../cloud/CloudAuthProvider", () => ({
  useCloudAuth: () => {
    const state = useSyncExternalStore(
      mocks.subscribeAuthState,
      mocks.getAuthState,
      mocks.getAuthState,
    );
    return {
      isLoaded: state.isLoaded,
      isSignedIn: state.isSignedIn,
      userId: state.userId,
      discovery: state.discovery,
      discoveryError: state.discoveryError,
      getToken: vi.fn(async () => null),
      fetchDiscovery: mocks.fetchDiscovery,
      signIn: mocks.signIn,
      signOut: mocks.signOut,
      deleteAccount: mocks.deleteAccount,
      refreshProfile: vi.fn(async () => null),
    };
  },
  useCloudUser: () => {
    const state = useSyncExternalStore(
      mocks.subscribeAuthState,
      mocks.getAuthState,
      mocks.getAuthState,
    );
    return {
      isLoaded: state.isLoaded,
      isSignedIn: state.isSignedIn,
      user: state.user,
    };
  },
}));

import { SettingsAuthRouteScreen } from "./SettingsAuthRouteScreen";

function setActEnvironment() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}

describe("SettingsAuthRouteScreen", () => {
  beforeEach(() => {
    setActEnvironment();
    vi.clearAllMocks();
    mocks.setAuthState({
      isLoaded: true,
      isSignedIn: false,
      userId: null,
      discovery: {
        passkeys_enabled: true,
        providers_enabled: ["apple", "github", "google"],
      },
      discoveryError: null,
      user: null,
    });
  });

  it("renders signed-out OpenConnectAuthView with discovery providers and triggers signIn/back", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);

    await act(async () => {
      root.render(<SettingsAuthRouteScreen />);
    });

    expect(mocks.fetchDiscovery).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Continue with Passkey");
    expect(container.textContent).toContain("Continue with Apple");
    expect(container.textContent).toContain("Continue with GitHub");
    expect(container.textContent).toContain("Continue with Google");

    const githubBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Continue with GitHub"),
    );
    expect(githubBtn).toBeTruthy();
    await act(async () => {
      githubBtn!.click();
    });
    expect(mocks.signIn).toHaveBeenCalledWith({ provider: "github" });

    const backBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Back"]');
    await act(async () => {
      backBtn!.click();
    });
    expect(mocks.goBack).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it("renders signed-in OpenConnectProfileView with Account and OpenConnect tabs and pops on sign-out", async () => {
    mocks.setAuthState({
      isSignedIn: true,
      userId: "usr_123",
      user: {
        accountId: "usr_123",
        email: "marcus@example.com",
        displayName: "Marcus",
        avatarUrl: null,
        linkedProviders: ["github"],
        passkeyCount: 1,
      },
    });

    const container = document.createElement("div");
    const root = createRoot(container);

    await act(async () => {
      root.render(<SettingsAuthRouteScreen />);
    });

    expect(container.textContent).toContain("Marcus");
    expect(container.textContent).toContain("marcus@example.com");
    expect(container.textContent).toContain("Sign out");
    expect(container.textContent).toContain("Delete account");

    const connectTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("data-role") === "tab" && btn.textContent?.includes("OpenConnect"),
    );
    await act(async () => {
      connectTab!.click();
    });
    expect(container.textContent).toContain("T3ConnectProfilePage");

    const accountTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.getAttribute("data-role") === "tab" && btn.textContent?.includes("Account"),
    );
    await act(async () => {
      accountTab!.click();
    });

    const deleteBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Delete account"),
    );
    await act(async () => {
      deleteBtn!.click();
    });
    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Delete account?",
        destructive: true,
      }),
    );

    // Simulate sign-out state transition -> stays on profile view (no sign-in flash) and calls goBack
    await act(async () => {
      mocks.setAuthState({
        isSignedIn: false,
        userId: null,
        user: null,
      });
    });
    expect(container.textContent).not.toContain("Continue with Passkey");
    expect(mocks.goBack).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });
});
