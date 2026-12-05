import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Children, harness } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let version = 0;
  return {
    Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
    harness: {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getVersion: () => version,
      notify: () => {
        version += 1;
        for (const listener of listeners) listener();
      },
      connectedEnvironments: [] as Array<{ environmentId: EnvironmentId; isEnabled: boolean }>,
      relayManagedIds: new Set<EnvironmentId>(),
      relayEnvironments: [] as Array<Record<string, unknown>>,
      presentation: null as Record<string, unknown> | null,
      catalogLastFailure: null as Record<string, unknown> | null,
      shellStatus: "empty" as "empty" | "cached" | "synchronizing" | "live",
      connectRelayEnvironment: vi.fn(async () => AsyncResult.success(undefined) as unknown),
      setEnvironmentEnabled: vi.fn(async () => AsyncResult.success(undefined) as unknown),
    },
  };
});

function useHarnessVersion() {
  return useSyncExternalStore(harness.subscribe, harness.getVersion, harness.getVersion);
}

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios" },
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button type="button" aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
      {children}
    </button>
  ),
  ScrollView: Children,
  View: Children,
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("@clerk/expo", () => ({
  useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "user_1" }),
  useUser: () => ({ user: { primaryEmailAddress: { emailAddress: "sam@example.com" } } }),
  useClerk: () => ({ signOut: vi.fn(async () => {}) }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    useHarnessVersion();
    if (atom === "catalog") {
      return AsyncResult.success({ lastFailure: harness.catalogLastFailure });
    }
    return harness.presentation;
  },
}));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("../../components/brandAssets", () => ({ T3_CODE_BRAND_MARK_SOURCE: 0 }));
vi.mock("../cloud/ConnectSignInButtons", () => ({ ConnectSignInButtons: () => null }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => null,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
  }: {
    label: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({ confirm: vi.fn() }));
vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { stateAtom: () => "catalog" },
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => "presentation" },
}));
vi.mock("../../state/shell", () => ({
  useEnvironmentShellReadiness: () => {
    useHarnessVersion();
    return { status: harness.shellStatus };
  },
}));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => true }));
vi.mock("./ConnectionDiagnosisDetails", () => ({
  useConnectionDiagnosis: () => ({ diagnosis: { summary: null } }),
}));
vi.mock("./ConnectionStatusDot", () => ({ ConnectionStatusDot: () => null }));
vi.mock("./useRetryEnvironment", () => ({ useRetryEnvironment: () => vi.fn() }));
vi.mock("./useConnectionController", () => ({
  useConnectionController: () => {
    useHarnessVersion();
    return {
      connectedEnvironments: harness.connectedEnvironments,
      relayManagedIds: harness.relayManagedIds,
      relayEnvironments: harness.relayEnvironments,
      relayEnvironmentLabels: new Map(
        harness.relayEnvironments.map((entry) => {
          const env = entry.environment as { environmentId: EnvironmentId; label: string };
          return [env.environmentId, env.label];
        }),
      ),
      availableRelayEnvironments: harness.relayEnvironments,
      relayDiscovery: {
        isListed: true,
        isRefreshing: false,
        isOffline: false,
        error: null,
        errorTraceId: null,
      },
      connectRelayEnvironment: harness.connectRelayEnvironment,
      setEnvironmentEnabled: harness.setEnvironmentEnabled,
      refreshRelayEnvironments: vi.fn(async () => {}),
      checkRelayRegistrations: vi.fn(async () => {}),
    };
  },
}));

import { T3ConnectComputerPicker } from "./T3ConnectComputerPicker";

const studioId = EnvironmentId.make("env_studio_1111");

function makeRelayEntry(id: EnvironmentId, label: string) {
  return {
    environment: {
      environmentId: id,
      label,
      endpoint: {
        httpBaseUrl: "https://studio.t3.codes",
        wsBaseUrl: "wss://studio.t3.codes",
        providerKind: "cloudflare_tunnel",
      },
      linkedAt: "2026-01-01T00:00:00.000Z",
    },
    availability: "online",
    status: {
      environmentId: id,
      status: "online",
      endpoint: {
        httpBaseUrl: "https://studio.t3.codes",
        wsBaseUrl: "wss://studio.t3.codes",
        providerKind: "cloudflare_tunnel",
      },
      compatibility: { status: "supported" },
      error: null,
      traceId: null,
    },
    error: null,
    traceId: null,
  };
}

function resetHarness() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.connectedEnvironments = [];
  harness.relayManagedIds = new Set();
  harness.relayEnvironments = [makeRelayEntry(studioId, "Studio Mac")];
  harness.presentation = null;
  harness.catalogLastFailure = null;
  harness.shellStatus = "empty";
  harness.connectRelayEnvironment.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  harness.setEnvironmentEnabled.mockReset().mockResolvedValue(AsyncResult.success(undefined));
}

it("first run opens the account's only computer without a tap, and does not reopen it after going back", async () => {
  resetHarness();
  harness.connectRelayEnvironment.mockImplementation(async () => {
    harness.relayManagedIds = new Set([studioId]);
    harness.presentation = {
      entry: { target: { label: "Studio Mac" } },
      connection: { phase: "connecting", awaitingApproval: true },
    };
    harness.catalogLastFailure = {
      _tag: "ConnectionTransientError",
      verificationCode: "ABCD-4321",
    };
    harness.notify();
    return AsyncResult.success(undefined);
  });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<T3ConnectComputerPicker autoOpenSingleComputer onAdvanced={vi.fn()} />);
    });
    expect(harness.connectRelayEnvironment).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Waiting for approval");
    expect(container.textContent).toContain("ABCD-4321");

    const backBtn = [...container.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === "Choose another computer",
    );
    await act(async () => {
      backBtn!.click();
    });
    expect(container.textContent).toContain("Open Studio Mac");
    expect(harness.connectRelayEnvironment).toHaveBeenCalledOnce();
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("registers the T3 Connect relay route even when the computer was already saved by direct pairing", async () => {
  resetHarness();
  harness.connectedEnvironments = [{ environmentId: studioId, isEnabled: true }];
  harness.relayManagedIds = new Set(); // Direct-paired only, no relay route yet.
  harness.presentation = {
    entry: { target: { label: "Studio Mac" } },
    connection: { phase: "connected", awaitingApproval: false },
  };
  harness.shellStatus = "live";
  const onSelectedLive = vi.fn();

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <T3ConnectComputerPicker
          variant="embedded"
          onAdvanced={vi.fn()}
          onSelectedLive={onSelectedLive}
        />,
      );
    });
    const openBtn = [...container.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Open Studio Mac"),
    );
    await act(async () => {
      openBtn!.click();
    });
    // Must register the relay route instead of skipping registration, and must not report live yet.
    expect(harness.connectRelayEnvironment).toHaveBeenCalledOnce();
    expect(onSelectedLive).not.toHaveBeenCalled();

    // Once relay route registration lands, onSelectedLive fires.
    await act(async () => {
      harness.relayManagedIds = new Set([studioId]);
      harness.notify();
    });
    expect(onSelectedLive).toHaveBeenCalledWith(studioId);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("surfaces relay registration and enable failures and retries the failed command", async () => {
  resetHarness();
  harness.connectRelayEnvironment
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Relay storage unavailable"))))
    .mockImplementationOnce(async () => {
      harness.relayManagedIds = new Set([studioId]);
      harness.presentation = {
        entry: { target: { label: "Studio Mac" } },
        connection: { phase: "connected", awaitingApproval: false },
      };
      harness.shellStatus = "live";
      harness.notify();
      return AsyncResult.success(undefined);
    });
  const onSelectedLive = vi.fn();

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <T3ConnectComputerPicker
          variant="embedded"
          onAdvanced={vi.fn()}
          onSelectedLive={onSelectedLive}
        />,
      );
    });

    const openBtn = [...container.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Open Studio Mac"),
    );
    await act(async () => {
      openBtn!.click();
    });

    expect(container.textContent).toContain("Could not connect to Studio Mac");
    expect(container.textContent).toContain("Relay storage unavailable");
    expect(onSelectedLive).not.toHaveBeenCalled();

    const retryBtn = [...container.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === "Try again",
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });

    expect(harness.connectRelayEnvironment).toHaveBeenCalledTimes(2);
    expect(onSelectedLive).toHaveBeenCalledWith(studioId);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

it("surfaces enable failures on a disabled computer and repeats enable on retry", async () => {
  resetHarness();
  harness.connectedEnvironments = [{ environmentId: studioId, isEnabled: false }];
  harness.relayManagedIds = new Set([studioId]);
  harness.setEnvironmentEnabled
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Could not enable route"))))
    .mockImplementationOnce(async () => {
      harness.connectedEnvironments = [{ environmentId: studioId, isEnabled: true }];
      harness.presentation = {
        entry: { target: { label: "Studio Mac" } },
        connection: { phase: "connected", awaitingApproval: false },
      };
      harness.shellStatus = "live";
      harness.notify();
      return AsyncResult.success(undefined);
    });
  const onSelectedLive = vi.fn();

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <T3ConnectComputerPicker
          variant="embedded"
          onAdvanced={vi.fn()}
          onSelectedLive={onSelectedLive}
        />,
      );
    });

    const openBtn = [...container.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Open Studio Mac"),
    );
    await act(async () => {
      openBtn!.click();
    });

    expect(container.textContent).toContain("Could not enable route");
    expect(harness.connectRelayEnvironment).not.toHaveBeenCalled();

    const retryBtn = [...container.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === "Try again",
    );
    await act(async () => {
      retryBtn!.click();
    });

    expect(harness.setEnvironmentEnabled).toHaveBeenCalledTimes(2);
    expect(onSelectedLive).toHaveBeenCalledWith(studioId);
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});
