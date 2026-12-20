import type { ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { setAgentAwarenessRelayTokenProvider } from "../agent-awareness/remoteRegistration";
import { requestConnectOnboarding } from "./connectOnboarding";
import { restoreCloudComposerDrafts } from "../../state/use-composer-drafts";

vi.mock("@clerk/expo", () => ({
  ClerkProvider: vi.fn(),
  useAuth: vi.fn(),
}));

const secureItems = new Map<string, string>();
const secureWrites: Array<() => void> = [];
vi.mock("expo-secure-store", () => ({
  getItem: (key: string) => secureItems.get(key) ?? null,
  getItemAsync: async (key: string) => secureItems.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    secureItems.set(key, value);
    for (const notify of secureWrites.splice(0)) notify();
  },
  deleteItemAsync: async (key: string) => void secureItems.delete(key),
}));

vi.mock("@clerk/expo/token-cache", () => ({
  tokenCache: {},
}));

vi.mock("../../lib/runtime", () => ({
  runtime: {
    runPromiseExit: vi.fn(),
  },
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: {
    removeRelayEnvironments: {},
  },
}));

vi.mock("./cloud-drafts", () => ({ removeCloudEnvironments: {} }));
vi.mock("./connectOnboarding", () => ({
  clearConnectOnboardingRequest: vi.fn(),
  requestConnectOnboarding: vi.fn(),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerCloudAccountId: vi.fn(async () => null),
  restoreCloudComposerDrafts: vi.fn(async () => undefined),
}));

vi.mock("./publicConfig", () => ({
  resolveCloudPublicConfig: vi.fn(() => ({
    clerk: { publishableKey: null },
    relay: { url: null },
  })),
  resolveRelayClerkTokenOptions: vi.fn(),
}));

vi.mock("../agent-awareness/remoteRegistration", () => ({
  releaseAgentAwarenessRelayTokenProvider: vi.fn(),
  setAgentAwarenessRelayTokenProvider: vi.fn(),
  unregisterAgentAwarenessDeviceForCurrentUser: vi.fn(),
}));

type ClerkListener = (resources: { readonly user: { readonly id: string } | null }) => void;

function fakeClerk() {
  const listeners = new Set<ClerkListener>();
  const clerk = {
    session: null,
    addListener: (listener: ClerkListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as Parameters<typeof cloudAccountService.attach>[0];
  const emit = (userId: string | null) => {
    for (const listener of listeners) listener({ user: userId === null ? null : { id: userId } });
  };
  return { clerk, emit };
}

afterEach(() => {
  deactivateCloudRelayAccount();
  secureItems.clear();
  vi.clearAllMocks();
});

describe("CloudAuthProvider relay account isolation", () => {
  it("clears relay and agent-awareness credentials before cleanup can fail", async () => {
    const tokenProvider = async () => "account-1-token";
    activateCloudRelayAccount("account-1", tokenProvider);
    expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1");

    deactivateCloudRelayAccount();
    const cleanup = Promise.reject(new Error("Persistence removal failed.")).catch(() => undefined);

    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();
    expect(vi.mocked(setAgentAwarenessRelayTokenProvider)).toHaveBeenLastCalledWith(null);
    await cleanup;
  });
});

describe("cloudAccountService", () => {
  it("activates the signed-in account once its drafts are restored", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };

    emit("account-1");
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
    expect(vi.mocked(restoreCloudComposerDrafts)).toHaveBeenCalledWith("account-1");
    // Clerk already had this account on its first emission, so this is not a fresh sign-in.
    expect(vi.mocked(requestConnectOnboarding)).not.toHaveBeenCalled();
  });

  it.effect("ends a launch-restored session when Clerk names another account", () =>
    Effect.gen(function* () {
      // A fresh module graph: the restore runs once per launch.
      vi.resetModules();
      const [registry, relay, restore, service] = yield* Effect.promise(() =>
        Promise.all([
          import("../../state/atom-registry"),
          import("@t3tools/client-runtime/relay"),
          import("./relaySessionRestore"),
          import("./cloudAccountService"),
        ]),
      );
      secureItems.set("t3code.cloud.relay-account", "account-1");
      const relayEntry = {
        enabled: true,
        target: { _tag: "RelayConnectionTarget" },
      } as unknown as ConnectionCatalogEntry;

      restore.restoreRelaySession([relayEntry]);
      const restored = registry.appAtomRegistry.get(relay.managedRelaySessionAtom);
      expect(restored?.accountId).toBe("account-1");

      const { clerk, emit } = fakeClerk();
      Object.assign(clerk, { session: { getToken: async () => "account-2-token" } });
      // Activation saves account 2 after it sets that account's session.
      const saved = new Promise<void>((resolve) => secureWrites.push(resolve));
      using _detach = { [Symbol.dispose]: service.cloudAccountService.attach(clerk) };
      emit("account-2");

      // Account 1's environments never get account 2's Clerk token.
      expect(yield* restored!.readClerkToken()).toBeNull();
      yield* Effect.promise(() => saved);
      expect(registry.appAtomRegistry.get(relay.managedRelaySessionAtom)?.accountId).toBe(
        "account-2",
      );
      expect(secureItems.get("t3code.cloud.relay-account")).toBe("account-2");
    }),
  );
});
