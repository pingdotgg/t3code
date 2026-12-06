import { EnvironmentId } from "@t3tools/contracts";
import type {
  RelayClientDeviceRecord,
  RelayClientEnvironmentRecord,
  RelayT3ChatLink,
} from "@t3tools/contracts/relay";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { AccountSettingsPanel } from "./AccountSettingsPanel";

const mockState = vi.hoisted(() => ({
  isLoaded: true,
  isSignedIn: false,
  clerkStatus: "ready" as "ready" | "error",
  user: null as {
    fullName?: string | null;
    username?: string | null;
    imageUrl?: string | null;
    primaryEmailAddress?: { emailAddress: string } | null;
  } | null,
  openUserProfile: vi.fn(),
  signOut: vi.fn<() => Promise<void>>(),
  openAuthPrompt: vi.fn(),
  environments: [] as ReadonlyArray<RelayClientEnvironmentRecord>,
  devices: [] as ReadonlyArray<RelayClientDeviceRecord>,
  t3ChatLink: { available: true, link: null } as {
    readonly available: boolean;
    readonly link: RelayT3ChatLink | null;
  },
  t3ChatHookCalls: 0,
  t3ChatPending: null as "link" | "unlink" | null,
  t3ChatLinkUrl: null as string | null,
  t3ChatLinkAction: vi.fn<() => Promise<void>>(),
  t3ChatUnlinkAction: vi.fn<() => Promise<void>>(),
  tunnelUsage: {
    used: 1 as number | null,
    limit: 3 as number | null,
    upgrade: "link" as "link" | "pro" | "premier" | null,
    loading: false,
    refresh: vi.fn(),
  },
}));

function resetMocks() {
  mockState.isLoaded = true;
  mockState.isSignedIn = false;
  mockState.clerkStatus = "ready";
  mockState.user = null;
  mockState.openUserProfile.mockReset();
  mockState.signOut.mockReset().mockResolvedValue(undefined);
  mockState.openAuthPrompt.mockReset();
  mockState.environments = [];
  mockState.devices = [];
  mockState.t3ChatLink = { available: true, link: null };
  mockState.t3ChatHookCalls = 0;
  mockState.t3ChatPending = null;
  mockState.t3ChatLinkUrl = null;
  mockState.t3ChatLinkAction.mockReset().mockResolvedValue(undefined);
  mockState.t3ChatUnlinkAction.mockReset().mockResolvedValue(undefined);
  mockState.tunnelUsage = {
    used: 1,
    limit: 3,
    upgrade: "link",
    loading: false,
    refresh: vi.fn(),
  };
}

vi.mock(import("@clerk/react"), async (original) => ({
  ...(await original()),
  useAuth: (() => ({
    isLoaded: mockState.isLoaded,
    isSignedIn: mockState.isSignedIn,
  })) as never,
  useUser: (() => ({
    isLoaded: mockState.isLoaded,
    isSignedIn: mockState.isSignedIn,
    user: mockState.user,
  })) as never,
  useClerk: (() => ({
    status: mockState.clerkStatus,
    openUserProfile: mockState.openUserProfile,
    signOut: mockState.signOut,
  })) as never,
}));

vi.mock(import("../clerk/useT3ConnectAuthPrompt"), async (original) => ({
  ...(await original()),
  useT3ConnectAuthPrompt: () => ({ openAuthPrompt: mockState.openAuthPrompt }),
}));

vi.mock(import("../clerk/useT3ChatLink"), async (original) => ({
  ...(await original()),
  useT3ChatLink: () => {
    mockState.t3ChatHookCalls += 1;
    return {
      linkState: {
        accountId: "user-1",
        data: mockState.t3ChatLink,
        error: null,
        errorTraceId: null,
        isPending: false,
        refresh: vi.fn(),
      },
      pending: mockState.t3ChatPending,
      linkUrl: mockState.t3ChatLinkUrl,
      link: mockState.t3ChatLinkAction,
      unlink: mockState.t3ChatUnlinkAction,
    };
  },
}));

vi.mock(import("../../cloud/managedRelayState"), async (original) => ({
  ...(await original()),
  useManagedRelayEnvironments: () => ({
    accountId: "user-1",
    data: mockState.environments,
    error: null,
    errorTraceId: null,
    isPending: false,
    refresh: vi.fn(),
  }),
  useManagedRelayDevices: () => ({
    accountId: "user-1",
    data: mockState.devices,
    error: null,
    errorTraceId: null,
    isPending: false,
    refresh: vi.fn(),
  }),
  useManagedRelayHostRequests: () => ({
    accountId: "user-1",
    data: [],
    error: null,
    errorTraceId: null,
    isPending: false,
    refresh: vi.fn(),
  }),
  useManagedRelayT3ChatLink: () => ({
    accountId: "user-1",
    data: mockState.t3ChatLink,
    error: null,
    errorTraceId: null,
    isPending: false,
    refresh: vi.fn(),
  }),
  useManagedTunnelUsage: () => mockState.tunnelUsage,
}));

function renderAccountPanel() {
  return render(
    <AppAtomRegistryProvider>
      <AccountSettingsPanel />
    </AppAtomRegistryProvider>,
    { router: "/settings/account" },
  );
}

describe("AccountSettingsPanel", () => {
  it("shows sign-in CTA when signed out and hides connected sections", async () => {
    resetMocks();
    await using _screen = await renderAccountPanel();

    const signInButton = page.getByRole("button", { name: "Sign in" });
    await expect.element(signInButton).toBeVisible();
    expect(page.getByRole("heading", { name: "T3 Connect", level: 2 }).query()).toBeNull();
    expect(page.getByRole("heading", { name: "T3 Chat", level: 2 }).query()).toBeNull();
    expect(page.getByRole("heading", { name: "Mobile clients", level: 2 }).query()).toBeNull();

    await userEvent.click(signInButton);
    expect(mockState.openAuthPrompt).toHaveBeenCalledTimes(1);
  });

  it("renders profile actions and T3 Connect, T3 Chat, and Mobile clients sections when signed in", async () => {
    resetMocks();
    mockState.isSignedIn = true;
    mockState.user = {
      fullName: "Ada Lovelace",
      primaryEmailAddress: { emailAddress: "ada@example.com" },
    };
    mockState.environments = [
      {
        environmentId: EnvironmentId.make("env-macbook"),
        label: "MacBook Pro",
        linkedAt: "2026-11-01T12:00:00Z",
        endpoint: {
          providerKind: "cloudflare_tunnel",
          httpBaseUrl: "https://env-macbook.example.com",
          wsBaseUrl: "wss://env-macbook.example.com",
        },
      },
    ];
    mockState.devices = [
      {
        deviceId: "dev-iphone" as RelayClientDeviceRecord["deviceId"],
        label: "Ada's iPhone",
        platform: "ios",
        iosMajorVersion: 18,
        appVersion: "1.4.0",
        updatedAt: "2026-11-03T15:05:00Z",
        notifications: {
          enabled: true,
          notifyOnApproval: true,
          notifyOnInput: false,
          notifyOnCompletion: true,
          notifyOnFailure: false,
        },
        liveActivities: {
          enabled: true,
        },
      },
    ];
    mockState.t3ChatLink = {
      available: true,
      link: {
        email: "ada@t3.chat",
        plan: "pro",
      },
    };

    await using _screen = await renderAccountPanel();

    await expect.element(page.getByText("Ada Lovelace")).toBeVisible();
    await expect.element(page.getByText("ada@example.com")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "T3 Connect" })).toBeVisible();
    await expect.element(page.getByText("MacBook Pro")).toBeVisible();
    await expect.element(page.getByText("1 of 3 tunnels in use")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "T3 Chat" })).toBeVisible();
    await expect.element(page.getByText("ada@t3.chat")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Mobile clients" })).toBeVisible();
    await expect.element(page.getByText("Ada's iPhone")).toBeVisible();
    await expect
      .element(page.getByText("Alerts enabled for approvals, completions."))
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Manage profile" }));
    expect(mockState.openUserProfile).toHaveBeenCalledWith();

    await userEvent.click(page.getByRole("button", { name: "Sign out" }));
    expect(mockState.signOut).toHaveBeenCalledTimes(1);
    expect(mockState.t3ChatHookCalls).toBe(1);
  });

  it("shares T3 Chat link pending state and link URL across T3 Connect and T3 Chat", async () => {
    resetMocks();
    mockState.isSignedIn = true;
    mockState.t3ChatPending = "link";
    mockState.t3ChatLinkUrl = "https://t3.chat/link/confirm";
    mockState.tunnelUsage = {
      used: 1,
      limit: 1,
      upgrade: "link",
      loading: false,
      refresh: vi.fn(),
    };

    await using _screen = await renderAccountPanel();

    expect(mockState.t3ChatHookCalls).toBe(1);
    expect(page.getByRole("link", { name: "t3.chat" }).elements()).toHaveLength(2);
    await expect.element(page.getByRole("button", { name: "Opening…" })).toBeDisabled();
  });

  it("shows a retry button when Clerk fails to load", async () => {
    resetMocks();
    mockState.clerkStatus = "error";
    await using _screen = await renderAccountPanel();

    await expect.element(page.getByText("Could not load T3 Connect")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Retry T3 Connect" })).toBeVisible();
  });
});
