import { RegistryContext } from "@effect/atom-react";
import { useSyncExternalStore } from "react";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  type AuthAccessStreamSnapshotEvent,
  type EnvironmentCloudLinkStateResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let version = 0;
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion: () => version,
    notify: () => {
      version += 1;
      for (const listener of listeners) {
        listener();
      }
    },
    cloudConfigured: true,
    auth: {
      isLoaded: true,
      isSignedIn: false,
      userId: null as string | null,
    },
    user: {
      primaryEmailAddress: { emailAddress: "sam@example.com" },
      fullName: "Sam",
    } as Record<string, unknown> | null,
    clerk: {
      client: { lastAuthenticationStrategy: "oauth_github" as string | null },
      signOut: vi.fn(async () => {}),
    },
    openAuthPromptForPhoneSetup: vi.fn(),
    reconcileCloudState: vi.fn(async () => true),
    refreshLinkState: vi.fn(),
    linkData: null as EnvironmentCloudLinkStateResult | null,
    linkPending: false,
    linkError: null as string | null,
    publishAgentActivity: false,
    turnOn: { kind: "here" as const } as
      | { readonly kind: "here" }
      | { readonly kind: "policy"; readonly reason: string }
      | { readonly kind: "on-host" },
    candidates: [] as Array<Record<string, unknown>>,
    discovered: new Map<string, Record<string, unknown>>(),
    accessSnapshot: null as AuthAccessStreamSnapshotEvent | null,
    createPairingCredential: vi.fn(),
    revokePairingLink: vi.fn(),
    approveConnectDevice: vi.fn(),
    checkReachability: vi.fn(async () => undefined as unknown),
    refreshDiscovery: vi.fn(async () => undefined as unknown),
    scopes: new Set<string>(),
  };
});

function useMockStateVersion() {
  return useSyncExternalStore(state.subscribe, state.getVersion, state.getVersion);
}

vi.mock(import("~/cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => state.cloudConfigured,
}));
vi.mock(import("@clerk/react"), async (original) => ({
  ...(await original()),
  useAuth: (() => {
    useMockStateVersion();
    return state.auth;
  }) as never,
  useUser: (() => {
    useMockStateVersion();
    return { user: state.user };
  }) as never,
  useClerk: (() => state.clerk) as never,
}));
vi.mock(import("../clerk/clerkLoadFailure"), async (original) => ({
  ...(await original()),
  useClerkLoadFailed: () => false,
}));
vi.mock(import("../clerk/useT3ConnectAuthPrompt"), async (original) => ({
  ...(await original()),
  useT3ConnectAuthPrompt: (() => ({
    openAuthPrompt: vi.fn(),
    openAuthPromptForPhoneSetup: state.openAuthPromptForPhoneSetup,
  })) as never,
}));
vi.mock(import("../clerk/T3ConnectAccountPages"), async (original) => ({
  ...(await original()),
  useT3ConnectAccountPage: (() => ({ open: null, portals: null })) as never,
}));
vi.mock(import("~/cloud/managedRelayState"), async (original) => ({
  ...(await original()),
  useManagedTunnelUsage: (() => ({ used: 0, limit: 3, loading: false, upgrade: null })) as never,
}));
vi.mock(import("~/cloud/useT3ConnectTurnOn"), async (original) => ({
  ...(await original()),
  useT3ConnectTurnOn: () => state.turnOn,
}));
vi.mock(import("~/cloud/useCloudLinkController"), async (original) => {
  const { resolveCloudLinkOwnership } = await import("~/cloud/t3ConnectState");
  return {
    ...(await original()),
    useCloudLinkController: ((environmentId: EnvironmentId | null) => {
      useMockStateVersion();
      return {
        isSignedIn: state.auth.isSignedIn,
        userId: state.auth.userId,
        linkState: {
          data: state.linkData,
          error: state.linkError,
          isPending: state.linkPending,
          refresh: state.refreshLinkState,
          target: environmentId ? { environmentId } : null,
        },
        ownership: resolveCloudLinkOwnership({
          linkData: state.linkData,
          signedInUserId: state.auth.userId,
          relayProviderKind: undefined,
          error: state.linkError,
        }),
        linked: state.linkData?.linked ?? false,
        linkRevoked: state.linkData?.linkRevoked ?? false,
        managedTunnelActive: state.linkData?.managedTunnelActive ?? false,
        managedTunnelOutOfSync: false,
        publishAgentActivity: state.publishAgentActivity,
        holdWebhooksWhileOffline: false,
        operationError: null,
        tunnelLimit: null,
        needsRelayConfiguration: () => false,
        reconcileCloudState: state.reconcileCloudState,
      };
    }) as never,
  };
});
vi.mock(import("../settings/useAccessEnvironment"), async (original) => ({
  ...(await original()),
  useAccessEnvironment: (() => ({
    candidates: state.candidates,
    environment: state.candidates[0] ?? null,
    label: (state.candidates[0] as { label?: string } | undefined)?.label ?? null,
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () =>
    (state.candidates[0] as { environmentId?: EnvironmentId } | undefined)?.environmentId ?? null,
  useRelayEnvironmentDiscovery: (() => ({
    environments: state.discovered,
    listed: true,
    refreshing: false,
    offline: false,
    error: Option.none(),
  })) as never,
}));
vi.mock(import("~/state/managedPolicy"), async (original) => ({
  ...(await original()),
  useManagedPolicy: () => undefined,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (_id: EnvironmentId, scope: string) => state.scopes.has(scope),
  useEnvironmentScope: (_id: EnvironmentId | null, scope: string) => state.scopes.has(scope),
  useEnvironmentSessionState: (() => ({
    data: {
      authenticated: true,
      scopes: [...state.scopes],
      auth: { policy: "remote-reachable" },
    },
  })) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => {
    useMockStateVersion();
    return {
      data: query === null ? null : state.accessSnapshot,
      error: null,
      isPending: false,
      refresh: vi.fn(),
    };
  }) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label?: string } | string) => {
    const label = typeof command === "string" ? command : (command?.label ?? "");
    if (label.includes("createPairingCredential") || label.includes("create-pairing")) {
      return state.createPairingCredential;
    }
    if (label.includes("revokePairingLink") || label.includes("revoke-pairing")) {
      return state.revokePairingLink;
    }
    if (label.includes("approveConnectDevice") || label.includes("approve-connect")) {
      return state.approveConnectDevice;
    }
    if (label.includes("reachability")) {
      return state.checkReachability;
    }
    return state.refreshDiscovery;
  }) as never,
}));

import {
  closeConnectPhone,
  consumePhoneSignInForOnboarding,
  openConnectPhone,
  pauseConnectPhoneForSignIn,
} from "~/cloud/phoneConnectFlow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { ConnectPhoneDialogHost } from "./ConnectPhoneDialog";

const studioId = EnvironmentId.make("env_studio_a1b2");

function makeCandidate(id: EnvironmentId, label: string, serverLabel = label) {
  return {
    environmentId: id,
    label,
    displayUrl: "http://127.0.0.1:3773",
    connection: { phase: "connected" },
    entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" } },
    serverConfig: {
      environment: {
        label: serverLabel,
        platform: { machine: "laptop", os: "darwin" },
      },
      directEndpoints: [],
      settings: {},
    },
  };
}

function setup() {
  closeConnectPhone();
  state.cloudConfigured = true;
  state.auth = { isLoaded: true, isSignedIn: false, userId: null };
  state.user = { primaryEmailAddress: { emailAddress: "sam@example.com" }, fullName: "Sam" };
  state.clerk.client.lastAuthenticationStrategy = "oauth_github";
  state.openAuthPromptForPhoneSetup.mockReset();
  state.reconcileCloudState.mockReset().mockResolvedValue(true);
  state.refreshLinkState.mockReset();
  state.checkReachability.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.refreshDiscovery.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.linkData = null;
  state.linkPending = false;
  state.linkError = null;
  state.publishAgentActivity = false;
  state.turnOn = { kind: "here" };
  state.candidates = [makeCandidate(studioId, "This Mac", "Studio Mac")];
  state.discovered = new Map([
    [
      studioId,
      {
        environment: {
          environmentId: studioId,
          label: "Studio Mac",
          endpoint: {
            httpBaseUrl: "https://studio.t3.codes",
            wsBaseUrl: "wss://studio.t3.codes",
            providerKind: "cloudflare_tunnel",
          },
          linkedAt: "2026-01-01T00:00:00.000Z",
        },
        availability: "online",
        status: Option.none(),
        error: Option.none(),
      },
    ],
  ]);
  state.accessSnapshot = null;
  state.scopes = new Set<string>([
    AuthAccessReadScope,
    AuthAccessWriteScope,
    AuthRelayReadScope,
    AuthRelayWriteScope,
    AuthOrchestrationReadScope,
    ...AuthStandardClientScopes,
  ]);
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

it("shows explicit sharing, advertised phone name when ready, Get the app QR on demand, and other-account mismatch", async () => {
  setup();
  state.auth = { isLoaded: true, isSignedIn: true, userId: "user_1" };
  state.linkData = {
    linked: false,
    cloudUserId: null,
    relayUrl: null,
    relayIssuer: null,
    publishAgentActivity: false,
  };
  openConnectPhone(studioId);

  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ConnectPhoneDialogHost />
    </RegistryContext.Provider>,
  );

  await vi.waitFor(() => expect(document.body.textContent).toContain("Share This Mac?"));
  expect(document.body.textContent).toContain("sam@example.com");
  expect(document.body.textContent).toContain("Last used here · GitHub");
  // Download QR stays off the main screen until Get the app is clicked.
  expect(document.body.textContent).not.toContain("Download only");

  await act(async () => button("Get the app").click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Download only"));
  await act(async () => button("Back to setup").click());

  await act(async () => button("Share This Mac").click());
  expect(state.reconcileCloudState).toHaveBeenCalledWith({
    managedTunnel: true,
    publish: false,
  });

  // Linked to another T3 account refuses to pretend this computer is ready.
  state.linkData = {
    linked: true,
    cloudUserId: "user_other",
    relayUrl: "https://relay.t3.codes",
    relayIssuer: null,
    managedTunnelActive: true,
    publishAgentActivity: true,
    reachability: {
      status: "reachable",
      checkedAt: "2026-01-01T00:00:00.000Z",
      readyConnections: 2,
      protocol: "quic",
    },
  };
  await act(async () => {
    state.notify();
  });
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("This Mac is linked to another T3 account."),
  );

  // Ready under the signed-in account uses the T3 Connect advertised name ("Studio Mac").
  state.linkData = {
    ...state.linkData,
    cloudUserId: "user_1",
  };
  state.accessSnapshot = {
    version: 1,
    revision: 1,
    type: "snapshot",
    payload: { pairingLinks: [], clientSessions: [] },
  };
  await act(async () => {
    state.notify();
  });
  await vi.waitFor(() => expect(document.body.textContent).toContain("Studio Mac is ready"));
  expect(document.body.textContent).toContain("Open Studio Mac");

  // A newly connected mobile session shows the calm receipt.
  state.accessSnapshot = {
    version: 1,
    revision: 2,
    type: "snapshot",
    payload: {
      pairingLinks: [],
      clientSessions: [
        {
          sessionId: AuthSessionId.make("mobile-1"),
          subject: "cloud-connect",
          scopes: [],
          method: "bearer-access-token",
          client: { deviceType: "mobile", label: "T3 Code Mobile", os: "iOS" },
          issuedAt: DateTime.makeUnsafe("2026-01-01T00:05:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"),
          lastConnectedAt: DateTime.makeUnsafe("2026-01-01T00:05:00.000Z"),
          connected: true,
          current: false,
        },
      ],
    },
  };
  await act(async () => {
    state.notify();
  });
  await vi.waitFor(() => expect(document.body.textContent).toContain("A phone connected"));
  expect(document.body.textContent).toContain("Mobile session active");

  // Connect another phone resets the baseline; a tablet connecting while Get the app is open
  // must still trigger the receipt upon returning instead of being absorbed into a new baseline.
  await act(async () => button("Connect another phone").click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Studio Mac is ready"));
  await act(async () => button("Get the app").click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Download only"));
  state.accessSnapshot = {
    version: 1,
    revision: 3,
    type: "snapshot",
    payload: {
      pairingLinks: [],
      clientSessions: [
        ...(state.accessSnapshot?.payload.clientSessions ?? []),
        {
          sessionId: AuthSessionId.make("tablet-2"),
          subject: "cloud-connect",
          scopes: [],
          method: "bearer-access-token",
          client: { deviceType: "tablet", label: "T3 Code Mobile", os: "iPadOS" },
          issuedAt: DateTime.makeUnsafe("2026-01-01T00:08:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"),
          lastConnectedAt: DateTime.makeUnsafe("2026-01-01T00:08:00.000Z"),
          connected: true,
          current: false,
        },
      ],
    },
  };
  await act(async () => {
    state.notify();
  });
  await act(async () => button("Back to setup").click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("A phone connected"));
});

it("pauses for sign-in and resumes on the same machine after Clerk signs in", async () => {
  setup();
  openConnectPhone(studioId);

  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ConnectPhoneDialogHost />
    </RegistryContext.Provider>,
  );

  await vi.waitFor(() => expect(document.body.textContent).toContain("Sign in to T3 Connect"));
  await act(async () => button("Sign in to T3 Connect").click());
  expect(state.openAuthPromptForPhoneSetup).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(document.body.textContent).not.toContain("Sign in to T3 Connect"));

  // Clerk completes sign-in -> dialog resumes automatically on the same computer.
  state.auth = { isLoaded: true, isSignedIn: true, userId: "user_1" };
  state.linkData = {
    linked: false,
    cloudUserId: null,
    relayUrl: null,
    relayIssuer: null,
    publishAgentActivity: false,
  };
  await act(async () => {
    state.notify();
  });
  await vi.waitFor(() => expect(document.body.textContent).toContain("Share This Mac?"));
});

it("restores phone setup and clears stored return intent when an OAuth callback modal is dismissed", async () => {
  setup();
  // Simulate returning from a browser OAuth redirect with pending return state already restored.
  pauseConnectPhoneForSignIn({
    requestedEnvironmentId: studioId,
    explicitSelection: true,
    previousAccountId: null,
  });

  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ConnectPhoneDialogHost />
    </RegistryContext.Provider>,
  );

  expect(document.body.textContent).not.toContain("Sign in to T3 Connect");

  // Clerk reopens its modal on the callback page (for example, for MFA), then the user dismisses it.
  const callbackModal = document.createElement("div");
  callbackModal.className = "cl-modalBackdrop";
  await act(async () => {
    document.body.appendChild(callbackModal);
  });
  await act(async () => {
    callbackModal.remove();
  });

  await vi.waitFor(() => expect(document.body.textContent).toContain("Sign in to T3 Connect"));
  expect(document.body.textContent).toContain("This Mac");
  expect(consumePhoneSignInForOnboarding()).toBe(false);
  expect(window.sessionStorage.getItem("t3code:phone-connect-return:v1")).toBeNull();
});

it("creates and revokes a direct pairing QR over Advanced without using loopback", async () => {
  setup();
  const candidate = makeCandidate(studioId, "This Mac", "Studio Mac");
  candidate.serverConfig.directEndpoints = [
    { kind: "tailnet", httpBaseUrl: "https://studio.tailnet.ts.net" },
  ] as never;
  state.candidates = [candidate];
  state.createPairingCredential.mockReset().mockResolvedValue(
    AsyncResult.success({
      id: "link_1",
      credential: "t3p_secret_123",
      expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
    }),
  );
  state.revokePairingLink.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  openConnectPhone(studioId);

  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ConnectPhoneDialogHost />
    </RegistryContext.Provider>,
  );

  await vi.waitFor(() => expect(document.body.textContent).toContain("Advanced"));
  await act(async () => button("Advanced").click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Create pairing QR"));
  await act(async () => button("Create pairing QR").click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Scan in T3 Code"));
  expect(state.createPairingCredential).toHaveBeenCalledOnce();

  // Opening Get the app and returning preserves the active pairing QR without unmounting it.
  await act(async () => button("Get the app").click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Download only"));
  await act(async () => button("Back to setup").click());
  await vi.waitFor(() => expect(document.body.textContent).toContain("Scan in T3 Code"));

  await act(async () => button("Revoke link").click());
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain("This pairing link is closed."),
  );
});

it("drops expired approval requests and lets the user pick among multiple pending codes", async () => {
  setup();
  state.auth = { isLoaded: true, isSignedIn: true, userId: "user_1" };
  state.linkData = {
    linked: true,
    cloudUserId: "user_1",
    relayUrl: "https://relay.t3.codes",
    relayIssuer: null,
    managedTunnelActive: true,
    publishAgentActivity: false,
    reachability: {
      status: "reachable",
      checkedAt: "2026-01-01T00:00:00.000Z",
      readyConnections: 2,
      protocol: "quic",
    },
  };
  state.approveConnectDevice.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.accessSnapshot = {
    version: 1,
    revision: 1,
    type: "snapshot",
    payload: {
      clientSessions: [],
      pairingLinks: [
        {
          id: "expired-link",
          subject: "cloud-connect",
          label: "Expired",
          scopes: [],
          createdAt: DateTime.makeUnsafe("2020-01-01T00:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2020-01-01T00:10:00.000Z"),
          connectDeviceRequest: {
            verificationCode: "DEAD-0000",
            client: { deviceType: "mobile", label: "Old Phone", os: "iOS" },
          },
        },
        {
          id: "active-1",
          subject: "cloud-connect",
          label: "Phone 1",
          scopes: [],
          createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2099-01-01T00:10:00.000Z"),
          connectDeviceRequest: {
            verificationCode: "AAAA-1111",
            client: { deviceType: "mobile", label: "Phone One", os: "iOS" },
          },
        },
        {
          id: "active-2",
          subject: "cloud-connect",
          label: "Phone 2",
          scopes: [],
          createdAt: DateTime.makeUnsafe("2026-01-01T00:01:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2099-01-01T00:11:00.000Z"),
          connectDeviceRequest: {
            verificationCode: "BBBB-2222",
            client: { deviceType: "tablet", label: "iPad Pro", os: "iPadOS" },
          },
        },
      ],
    },
  };
  openConnectPhone(studioId);

  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <ConnectPhoneDialogHost />
    </RegistryContext.Provider>,
  );

  await vi.waitFor(() => expect(document.body.textContent).toContain("AAAA-1111"));
  expect(document.body.textContent).not.toContain("DEAD-0000");

  await act(async () => button("BBBB-2222").click());
  await act(async () => button("Approve").click());
  expect(state.approveConnectDevice).toHaveBeenCalledWith({
    environmentId: studioId,
    input: { pairingLinkId: "active-2" },
  });
});

it("uses remote server network state for saved remote computers in Electron Advanced pairing", async () => {
  setup();
  const remoteId = EnvironmentId.make("env_remote_9999");
  const primaryCandidate = makeCandidate(studioId, "This Mac", "Studio Mac");
  const remoteCandidate = makeCandidate(remoteId, "Linux Box", "Linux Box");
  remoteCandidate.serverConfig.directEndpoints = [
    { kind: "tailnet", httpBaseUrl: "https://linux.tailnet.ts.net" },
  ] as never;
  state.candidates = [primaryCandidate, remoteCandidate];
  const previousBridge = window.desktopBridge;
  window.desktopBridge = {
    setServerExposureMode: vi.fn(),
  } as never;
  try {
    openConnectPhone(remoteId);
    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ConnectPhoneDialogHost />
      </RegistryContext.Provider>,
    );
    await vi.waitFor(() => expect(document.body.textContent).toContain("Advanced"));
    await act(async () => button("Advanced").click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Create pairing QR"));
  } finally {
    if (previousBridge === undefined) {
      delete window.desktopBridge;
    } else {
      window.desktopBridge = previousBridge;
    }
  }
});
