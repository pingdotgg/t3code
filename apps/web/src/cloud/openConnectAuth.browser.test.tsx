import "~/index.css";

import type { DesktopOpenConnectAuthState } from "@t3tools/contracts";
import type {
  OpenConnectAuthDiscovery,
  OpenConnectUserProfile,
} from "@t3tools/contracts/openconnect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../test/render";
import { OpenConnectAccountDialog } from "../components/auth/OpenConnectAccountDialog";
import { OpenConnectSignInDialog } from "../components/auth/OpenConnectSignInDialog";
import {
  T3ConnectSidebarAvatar,
  T3ConnectSidebarSignIn,
} from "../components/auth/T3ConnectSidebarSignIn";
import { SidebarProvider } from "../components/ui/sidebar";
import { OpenConnectAuthProvider, useCloudAuth } from "./openConnectAuth";

const TEST_DISCOVERY: OpenConnectAuthDiscovery = {
  issuer: "https://relay.example.test",
  authorization_endpoint: "https://relay.example.test/oauth/authorize",
  token_endpoint: "https://relay.example.test/oauth/token",
  device_authorization_endpoint: "https://relay.example.test/oauth/device_authorization",
  jwks_uri: "https://relay.example.test/oauth/jwks.json",
  userinfo_endpoint: "https://relay.example.test/v1/auth/me",
  grant_types_supported: ["authorization_code", "refresh_token"],
  response_types_supported: ["code"],
  code_challenge_methods_supported: ["S256"],
  dpop_signing_alg_values_supported: ["ES256"],
  token_endpoint_auth_methods_supported: ["none"],
  scopes_supported: ["openid", "profile", "email"],
  openconnect_version: "2",
  passkeys_enabled: true,
  signup_mode: "owner_bootstrap_token",
  providers_enabled: ["github", "google"],
  rp_id: "relay.example.test",
  env_domain: "env.example.test",
};

const TEST_USER: OpenConnectUserProfile = {
  id: "usr_123",
  email: "marcus@example.test",
  displayName: "Marcus",
  avatarUrl: null,
  createdAt: "2026-11-29T00:00:00.000Z",
  passkeyCount: 1,
  linkedProviders: ["github"],
};

function stubEnv(key: string, value: string): Disposable {
  vi.stubEnv(key, value);
  return { [Symbol.dispose]: () => void vi.unstubAllEnvs() };
}

function AuthProbe() {
  const auth = useCloudAuth();
  return (
    <div>
      <span data-testid="status">{auth.status}</span>
      <span data-testid="signed-in">{String(auth.isSignedIn)}</span>
      <span data-testid="user-id">{auth.userId ?? "none"}</span>
      <button type="button" onClick={() => auth.openSignIn()}>
        Open Sign In
      </button>
      <button type="button" onClick={() => auth.openAccount("t3-connect")}>
        Open Account
      </button>
    </div>
  );
}

describe("OpenConnectAuthProvider and UI", () => {
  it("hydrates browser discovery/session, renders dynamic social providers, and handles 404 Signal API", async () => {
    using _env = stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");

    const signalUnknownSpy = vi.fn(async () => undefined);
    class MockPublicKeyCredential {
      readonly id = "cred-unknown-1";
      readonly rawId = new ArrayBuffer(4);
      readonly type = "public-key";
      readonly authenticatorAttachment = "platform";
      readonly response = {};
      getClientExtensionResults() {
        return {};
      }
      toJSON() {
        return { id: this.id, type: this.type, response: {} };
      }
      static async getClientCapabilities() {
        return {
          conditionalGet: false,
          immediateGet: true,
          userVerifyingPlatformAuthenticator: true,
          signalUnknownCredential: true,
        };
      }
      static signalUnknownCredential = signalUnknownSpy;
      static parseRequestOptionsFromJSON(raw: Record<string, unknown>) {
        return raw;
      }
      static parseCreationOptionsFromJSON(raw: Record<string, unknown>) {
        return raw;
      }
    }
    using _pkc = stubGlobal("PublicKeyCredential", MockPublicKeyCredential);

    const getCredentialsSpy = vi.fn(async (opts?: { uiMode?: string }) => {
      if (opts?.uiMode === "immediate") {
        throw new DOMException("Not allowed", "NotAllowedError");
      }
      return new MockPublicKeyCredential() as unknown as PublicKeyCredential;
    });
    using _nav = stubGlobal("navigator", {
      credentials: {
        get: getCredentialsSpy,
      },
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return Response.json(TEST_DISCOVERY);
      }
      if (url.endsWith("/v1/auth/session")) {
        return Response.json({ signedIn: false, user: null });
      }
      if (url.endsWith("/v1/auth/passkey/login/options")) {
        return Response.json({
          loginTicket: "ticket-1",
          publicKey: { challenge: "abc", rpId: "relay.example.test", allowCredentials: [] },
        });
      }
      if (url.endsWith("/v1/auth/passkey/login/verify")) {
        return Response.json(
          {
            error: "unknown_credential",
            rpId: "relay.example.test",
            credentialId: "cred-unknown-1",
          },
          { status: 404 },
        );
      }
      return Response.json({}, { status: 404 });
    });
    using _fetch = stubGlobal("fetch", fetchMock);

    await using _screen = await render(
      <OpenConnectAuthProvider>
        <SidebarProvider>
          <AuthProbe />
          <T3ConnectSidebarSignIn />
          <T3ConnectSidebarAvatar />
        </SidebarProvider>
        <OpenConnectSignInDialog />
        <OpenConnectAccountDialog />
      </OpenConnectAuthProvider>,
    );

    await expect.element(page.getByTestId("status")).toHaveTextContent("ready");
    await expect.element(page.getByTestId("signed-in")).toHaveTextContent("false");

    // Clicking "Sign in to T3 Connect" tries immediate mediation first, then falls back to opening the dialog.
    await userEvent.click(page.getByRole("button", { name: "Sign in to T3 Connect" }));

    await expect.element(page.getByRole("dialog")).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Continue with GitHub" }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Continue with Google" }))
      .toBeInTheDocument();

    // Explicit passkey sign-in hits 404 and triggers PublicKeyCredential.signalUnknownCredential.
    await userEvent.click(page.getByRole("button", { name: "Sign in with passkey" }));
    await expect.poll(() => signalUnknownSpy.mock.calls.length).toBe(1);
    expect(signalUnknownSpy).toHaveBeenCalledWith({
      rpId: "relay.example.test",
      credentialId: "cred-unknown-1",
    });
  });

  it("uses window.desktopBridge.openConnectAuth in Electron mode and preserves account tabs", async () => {
    using _env = stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");

    let currentState: DesktopOpenConnectAuthState = {
      relayUrl: "https://relay.example.test",
      signedIn: true,
      accountId: TEST_USER.id,
      email: TEST_USER.email,
      displayName: TEST_USER.displayName,
      accessToken: "desktop-access-token",
      accessTokenExpiresAt: 4_102_444_800_000,
    };
    const listeners = new Set<(state: DesktopOpenConnectAuthState) => void>();

    const bridge = {
      getState: vi.fn(async () => currentState),
      signIn: vi.fn(async () => currentState),
      getToken: vi.fn(async () => currentState.accessToken),
      signOut: vi.fn(async () => {
        currentState = {
          relayUrl: "https://relay.example.test",
          signedIn: false,
          accountId: null,
          email: null,
          displayName: null,
          accessToken: null,
          accessTokenExpiresAt: null,
        };
        for (const fn of listeners) fn(currentState);
      }),
      onStateChange: vi.fn((listener: (state: DesktopOpenConnectAuthState) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    };

    const existingDesktopBridge = window.desktopBridge;
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { ...existingDesktopBridge, openConnectAuth: bridge },
    });
    using _desktopBridgeRestore = {
      [Symbol.dispose]: () => {
        Object.defineProperty(window, "desktopBridge", {
          configurable: true,
          value: existingDesktopBridge,
        });
      },
    };

    using _fetch = stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/.well-known/oauth-authorization-server")) {
          return Response.json(TEST_DISCOVERY);
        }
        if (url.endsWith("/v1/auth/passkeys")) {
          return Response.json({ passkeys: [] });
        }
        return Response.json({});
      }),
    );

    await using _screen = await render(
      <OpenConnectAuthProvider>
        <SidebarProvider>
          <AuthProbe />
          <T3ConnectSidebarAvatar />
        </SidebarProvider>
        <OpenConnectAccountDialog />
      </OpenConnectAuthProvider>,
    );

    await expect.element(page.getByTestId("signed-in")).toHaveTextContent("true");
    await expect.element(page.getByTestId("user-id")).toHaveTextContent("usr_123");

    await userEvent.click(page.getByRole("button", { name: "Open Account" }));
    await expect.element(page.getByRole("dialog")).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Account" })).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Mobile clients" })).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "T3 Connect" })).toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "T3 Chat" })).toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Account" }));
    await userEvent.click(page.getByRole("button", { name: "Sign out" }));

    await expect.element(page.getByTestId("signed-in")).toHaveTextContent("false");
    expect(bridge.signOut).toHaveBeenCalledTimes(1);
  });
});
