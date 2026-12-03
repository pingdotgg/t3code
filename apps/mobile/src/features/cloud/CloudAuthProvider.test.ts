import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import { setAgentAwarenessRelayTokenProvider } from "../agent-awareness/remoteRegistration";
import { requestConnectOnboarding } from "./connectOnboarding";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import { resolveCloudPublicConfig } from "./publicConfig";
import { rememberRelayAccount, restoreRelaySession } from "./relaySessionRestore";
import { shouldDeferClerkAttach } from "./CloudAuthProvider";

const secureStore = vi.hoisted(() => new Map<string, string>());
const bootSnapshotMock = vi.hoisted(() => ({
  current: null as { readonly hasRelayEnvironments?: boolean } | null,
}));

vi.mock("../../persistence/boot-snapshot", () => ({
  readBootSnapshotSync: () => bootSnapshotMock.current,
}));
vi.mock("../home/home-launch-splash", () => ({
  onPostLaunchIdleReady: vi.fn(() => () => undefined),
}));

vi.mock("expo-secure-store", () => ({
  getItem: (key: string) => secureStore.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    secureStore.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    secureStore.delete(key);
  },
}));

vi.mock("@clerk/expo", () => ({
  ClerkProvider: vi.fn(),
  useAuth: vi.fn(),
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

function fakeClerk(token: string | null = null) {
  const listeners = new Set<ClerkListener>();
  const clerk = {
    session: token === null ? null : { getToken: async () => token },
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
  secureStore.clear();
  bootSnapshotMock.current = null;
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

  it("retries an activation whose draft restore failed on the next emission", async () => {
    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
    vi.mocked(restoreCloudComposerDrafts).mockRejectedValueOnce(new Error("Storage busy."));

    emit("account-1");
    await vi.waitFor(() => expect(cloudAccountService.getState()._tag).toBe("Failed"));
    expect(appAtomRegistry.get(managedRelaySessionAtom)).toBeNull();

    emit("account-1");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-1"),
    );
  });
});

describe("relay session restored at launch", () => {
  const savedAccountKey = "t3code.cloud.relay-account";
  const restoreFor = (accountId: string) => {
    secureStore.set(savedAccountKey, accountId);
    vi.mocked(resolveCloudPublicConfig).mockReturnValueOnce({
      clerk: { publishableKey: "pk_test", jwtTemplate: null },
      relay: { url: "https://relay.example.test" },
      observability: { tracesUrl: null, tracesDataset: null, tracesToken: null },
    });
    expect(restoreRelaySession()).toBe(true);
    return appAtomRegistry.get(managedRelaySessionAtom);
  };

  effectIt.effect("keeps the restored session when Clerk names the same account", () =>
    Effect.gen(function* () {
      const restored = restoreFor("account-1");
      expect(restored?.accountId).toBe("account-1");
      if (restored === null) return;
      // Started before Clerk loads: it waits for the activated account's token reader.
      const earlyRead = yield* Effect.forkChild(restored.readClerkToken());

      const { clerk, emit } = fakeClerk("account-1-token");
      using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
      emit("account-1");
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(cloudAccountService.getState()._tag).toBe("Active")),
      );

      expect(appAtomRegistry.get(managedRelaySessionAtom)).toBe(restored);
      expect(yield* Fiber.join(earlyRead)).toBe("account-1-token");
    }),
  );

  effectIt.effect(
    "cancels a pending handoff on detach so attaching account B can never leak B's token to account A",
    () =>
      Effect.gen(function* () {
        const restoredA = restoreFor("account-A");
        expect(restoredA?.accountId).toBe("account-A");
        if (restoredA === null) return;

        // Account A started reading a Clerk token before Clerk attached.
        const inFlightReadForA = yield* Effect.forkChild(restoredA.readClerkToken());

        // Attach and immediately detach (simulating Clerk teardown before account B attaches).
        const firstClerk = fakeClerk("token-A");
        const detachFirst = cloudAccountService.attach(firstClerk.clerk);
        detachFirst();

        // Attaching account B must never resolve account A's pending read with account B's token.
        const secondClerk = fakeClerk("token-B");
        using _detachSecond = { [Symbol.dispose]: cloudAccountService.attach(secondClerk.clerk) };
        secondClerk.emit("account-B");
        yield* Effect.promise(() =>
          vi.waitFor(() =>
            expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-B"),
          ),
        );

        expect(yield* Fiber.join(inFlightReadForA)).toBeNull();
      }),
  );

  effectIt.effect(
    "never hands account B's token reader to a pending restored read for account A even without detach",
    () =>
      Effect.gen(function* () {
        const restoredA = restoreFor("account-A");
        expect(restoredA?.accountId).toBe("account-A");
        if (restoredA === null) return;

        const inFlightReadForA = yield* Effect.forkChild(restoredA.readClerkToken());
        rememberRelayAccount("account-B", async () => "secret-token-B");

        expect(yield* Fiber.join(inFlightReadForA)).toBeNull();
      }),
  );

  it("drops the restored session before cleanup when Clerk names another account", async () => {
    restoreFor("account-1");
    const sessionAtCleanup: Array<string | null> = [];
    vi.mocked(getComposerCloudAccountId).mockImplementationOnce(async () => {
      sessionAtCleanup.push(appAtomRegistry.get(managedRelaySessionAtom)?.accountId ?? null);
      return null;
    });

    const { clerk, emit } = fakeClerk();
    using _detach = { [Symbol.dispose]: cloudAccountService.attach(clerk) };
    emit("account-2");
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(managedRelaySessionAtom)?.accountId).toBe("account-2"),
    );

    expect(sessionAtCleanup).toEqual([null]);
    expect(secureStore.get(savedAccountKey)).toBe("account-2");
  });

  it("restores nothing after a sign-out", () => {
    secureStore.set(savedAccountKey, "account-1");
    deactivateCloudRelayAccount();
    expect(secureStore.has(savedAccountKey)).toBe(false);
  });
});

describe("shouldDeferClerkAttach", () => {
  it("does not defer when no boot snapshot exists and no relay session was restored", () => {
    bootSnapshotMock.current = null;
    expect(shouldDeferClerkAttach()).toBe(false);
  });

  it("does not defer when hasRelayEnvironments is unknown or true without a restored relay session", () => {
    bootSnapshotMock.current = {};
    expect(shouldDeferClerkAttach()).toBe(false);

    bootSnapshotMock.current = { hasRelayEnvironments: true };
    expect(shouldDeferClerkAttach()).toBe(false);
  });

  it("defers when the boot snapshot confirms there are no saved relay environments", () => {
    bootSnapshotMock.current = { hasRelayEnvironments: false };
    expect(shouldDeferClerkAttach()).toBe(true);
  });

  it("defers when restoreRelaySession already restored a relay session", () => {
    bootSnapshotMock.current = { hasRelayEnvironments: true };
    secureStore.set("t3code.cloud.relay-account", "account-1");
    vi.mocked(resolveCloudPublicConfig).mockReturnValueOnce({
      clerk: { publishableKey: "pk_test", jwtTemplate: null },
      relay: { url: "https://relay.example.test" },
      observability: { tracesUrl: null, tracesDataset: null, tracesToken: null },
    });
    expect(restoreRelaySession()).toBe(true);
    expect(shouldDeferClerkAttach()).toBe(true);
  });
});
