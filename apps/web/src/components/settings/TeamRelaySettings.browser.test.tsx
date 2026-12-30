import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type TeamRelayComplianceDirectory } from "@t3tools/contracts/teamRelayChat";
import {
  type TeamRelayHold,
  type TeamRelayOrg,
  type TeamRelayPerson,
  type TeamRelayStatus,
} from "@t3tools/contracts/teamRelay";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { MessagingSettingsPanel } from "./TeamRelaySettings";

const environmentId = EnvironmentId.make("laptop");
const KEY = "a".repeat(64);

const state = vi.hoisted(() => ({
  googleClientId: "",
  truSphereUrl: "",
  openExternal: vi.fn(async (_url: string) => {}),
  url: "wss://r.test/",
  urlListeners: new Set<() => void>(),
  refreshStatus: vi.fn(),
  status: null as TeamRelayStatus | null,
  people: [] as TeamRelayPerson[],
  org: null as TeamRelayOrg | null,
  holds: [] as TeamRelayHold[],
  directory: null as TeamRelayComplianceDirectory | null,
  run: vi.fn(
    async (_value: unknown): Promise<{ _tag: string; value?: unknown; cause?: unknown }> => ({
      _tag: "Success",
      value: undefined,
    }),
  ),
  /** The Connect button's relay-trust try, before any Google sign-in. */
  relayTrust: vi.fn(
    async (_value: unknown): Promise<{ _tag: string; value?: unknown; cause?: unknown }> => ({
      _tag: "Success",
      value: { connected: false },
    }),
  ),
  update: vi.fn(),
}));

// Test as a release build, which bakes the org's relay into the client.
vi.mock("@t3tools/contracts/settings", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  TEAM_RELAY_BUILT_IN: true,
}));
vi.mock("../../state/teamRelay", () => ({
  teamRelayEnvironment: {
    status: () => "status",
    people: () => "people",
    org: () => "org",
    holds: () => "holds",
    complianceDirectory: () => "directory",
    rotateKey: { permissionAtom: () => Atom.make(true) },
    startTruSphereSignIn: { permissionAtom: () => Atom.make(true) },
    connectTruSphere: {},
    completeTruSphereSignIn: {},
    cancelTruSphereSignIn: {},
    admin: { permissionAtom: () => Atom.make(true) },
    compliance: { permissionAtom: () => Atom.make(true) },
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: "status" | "people" | "org" | "holds" | "directory") => ({
    data: state[atom],
    isPending: false,
    error: null,
    refresh: atom === "status" ? state.refreshStatus : () => {},
  }),
}));
// Google's script can't load in tests; its button hands back a token.
vi.mock("./TeamRelayGoogleSignIn", () => ({
  googleSignInSupported: () => true,
  GoogleSignInButton: ({ nonce, onToken }: { nonce: string; onToken: (token: string) => void }) => (
    <button type="button" onClick={() => onToken(`token-for-${nonce}`)}>
      Google
    </button>
  ),
}));
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ shell: { openExternal: state.openExternal } }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (_command: unknown, options?: { label?: string }) =>
    options?.label === "connect TruSphere through Messaging" ? state.relayTrust : state.run,
}));
vi.mock("./SettingsScopeContext", async (importOriginal) => {
  return {
    ...(await importOriginal<object>()),
    useSettingsScope: () => ({
      environment: { environmentId, connection: { phase: "connected" } },
      targets: [],
    }),
    useOptionalSettingsScope: () => null,
  };
});
vi.mock("./useScopedSettings", async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    state.urlListeners.add(listener);
    return () => state.urlListeners.delete(listener);
  };
  return {
    ...(await importOriginal<object>()),
    useScopedSettings: () => ({
      teamRelayUrl: useSyncExternalStore(subscribe, () => state.url),
      teamRelayGoogleClientId: state.googleClientId,
      teamRelayTruSphereUrl: state.truSphereUrl,
      teamRelayRemoteAccess: true,
      messagingDoNotDisturbFromStatus: null,
      pingFeatures: { webhooks: true },
    }),
    useUpdateScopedSettings: () => state.update,
  };
});
/** The server applying a settings change, as the settings stream would deliver it. */
const serverSetsUrl = (url: string) => {
  state.url = url;
  for (const listener of state.urlListeners) listener();
};

const connectedAs = (
  orgRole: TeamRelayPerson["orgRole"],
  permissions: Partial<NonNullable<TeamRelayStatus["permissions"]>> = {},
): TeamRelayStatus => ({
  url: "wss://r.test/",
  pubkey: KEY,
  state: "connected",
  identity: { personId: "me", email: "me@x.test", displayName: "Me", orgRole },
  detail: null,
  permissions: {
    confidentialMode: false,
    complianceOfficer: false,
    invites: orgRole === "member" ? "request" : "add",
    ...permissions,
  },
  googleNonces: { bind: "bind-nonce", stepUp: "step-up-nonce" },
  complianceSession: null,
});

const setup = (status: TeamRelayStatus, extra: Partial<typeof state> = {}) => {
  Object.assign(state, {
    googleClientId: "client.apps.googleusercontent.com",
    truSphereUrl: "",
    status,
    people: [],
    org: null,
    holds: [],
    directory: null,
    ...extra,
  });
  state.run.mockReset();
  state.run.mockImplementation(async () => ({ _tag: "Success", value: undefined }));
  state.relayTrust.mockReset();
  state.relayTrust.mockImplementation(async () => ({
    _tag: "Success",
    value: { connected: false },
  }));
  state.openExternal.mockClear();
  state.refreshStatus.mockClear();
};

describe("MessagingSettingsPanel", () => {
  it("re-reads the status once the server has the new relay URL", async () => {
    state.status = {
      ...connectedAs("member"),
      url: null,
      pubkey: null,
      state: "not-configured",
      identity: null,
      permissions: null,
      googleNonces: null,
    };
    state.url = "";
    await using screen = await render(<MessagingSettingsPanel />);
    state.refreshStatus.mockClear();
    // The setting lands on the server after the save; only then does the status change.
    await act(async () => serverSetsUrl("wss://r.test/"));
    expect(state.refreshStatus).toHaveBeenCalledTimes(1);
    await screen.rerender(<MessagingSettingsPanel />);
    expect(state.refreshStatus).toHaveBeenCalledTimes(1);
  });

  it("still asks for the relay URL in a built-in build when the server has none", async () => {
    const notConfigured: TeamRelayStatus = {
      ...connectedAs("member"),
      url: null,
      pubkey: null,
      state: "not-configured",
      identity: null,
      permissions: null,
      googleNonces: null,
    };
    setup(notConfigured, { url: "" });
    {
      await using _ = await render(<MessagingSettingsPanel />);
      await expect.element(page.getByRole("textbox", { name: "Relay URL" })).toBeVisible();
    }
    setup(connectedAs("member"), { url: "wss://r.test/" });
    await using _ = await render(<MessagingSettingsPanel />);
    await expect.element(page.getByText("Connected")).toBeVisible();
    expect(page.getByRole("textbox", { name: "Relay URL" }).elements()).toHaveLength(0);
  });

  it("shows an unbound key with nothing for a non-admin to manage", async () => {
    setup({ ...connectedAs("member"), state: "unbound", identity: null, permissions: null });
    state.googleClientId = "";
    await using _ = await render(<MessagingSettingsPanel />);
    await expect.element(page.getByText("Waiting for an admin")).toBeVisible();
    await expect.element(page.getByText(KEY)).toBeVisible();
    expect(page.getByText("People").elements()).toHaveLength(0);
    state.refreshStatus.mockClear();
    await userEvent.click(page.getByRole("button", { name: "Check again" }));
    expect(state.refreshStatus).toHaveBeenCalledTimes(1);
    expect(page.getByText("Sign in with Google").elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Sign in with TruSphere" }).elements()).toHaveLength(0);
  });

  it("signs in through TruSphere in the system browser, then re-reads the status on return", async () => {
    setup(
      { ...connectedAs("member"), state: "unbound", identity: null, permissions: null },
      { googleClientId: "", truSphereUrl: "https://trusphere.test" },
    );
    const start = "https://trusphere.test/api/v1/auth/relay/start?nonce=n&state=s&return=r";
    state.run.mockImplementation(async () => ({ _tag: "Success", value: { url: start } }));
    state.openExternal.mockClear();
    await using _ = await render(<MessagingSettingsPanel />);
    expect(page.getByRole("button", { name: "Google" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("button", { name: "Sign in with TruSphere" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { transport: expect.any(String), clientSessionId: expect.any(String) },
    });
    expect(state.openExternal).toHaveBeenCalledWith(start);
    // An older server names no state, so the sign-in comes back over loopback.
    await expect.element(page.getByText("Finish in your browser", { exact: false })).toBeVisible();
    state.refreshStatus.mockClear();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(state.refreshStatus).toHaveBeenCalledTimes(1);
  });

  it("finishes a sign-in from another computer with the code TruSphere shows, or cancels it", async () => {
    setup(
      { ...connectedAs("member"), state: "unbound", identity: null, permissions: null },
      { googleClientId: "", truSphereUrl: "https://trusphere.test" },
    );
    const start = "https://trusphere.test/api/v1/auth/relay/start?transport=https_code&state=s1";
    state.run.mockImplementation(async (value) => {
      const input = (value as { input: Record<string, unknown> }).input;
      return input.code !== undefined
        ? { _tag: "Success", value: { claims: null } }
        : input.state !== undefined
          ? { _tag: "Success", value: undefined }
          : { _tag: "Success", value: { url: start, state: "s1" } };
    });
    await using _ = await render(<MessagingSettingsPanel />);

    await userEvent.click(page.getByRole("button", { name: "Sign in with TruSphere" }));
    await userEvent.click(page.getByRole("button", { name: "Cancel" }));
    const cancelInput = state.run.mock.calls.at(-1)?.[0] as { input: Record<string, unknown> };
    expect(cancelInput.input).toEqual({ state: "s1", clientSessionId: expect.any(String) });

    await userEvent.click(page.getByRole("button", { name: "Sign in with TruSphere" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Code from TruSphere" }), " ab-12 ");
    state.refreshStatus.mockClear();
    await userEvent.click(page.getByRole("button", { name: "Finish sign-in" }));
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId,
      input: { state: "s1", code: "ab-12", clientSessionId: expect.any(String) },
    });
    expect(state.refreshStatus).toHaveBeenCalledTimes(1);
  });

  it("offers only TruSphere sign-in once a TruSphere URL is set", async () => {
    setup(
      { ...connectedAs("member"), state: "unbound", identity: null, permissions: null },
      { truSphereUrl: "https://trusphere.test" },
    );
    await using _ = await render(<MessagingSettingsPanel />);
    await expect
      .element(page.getByRole("button", { name: "Sign in with TruSphere" }))
      .toBeVisible();
    expect(page.getByRole("button", { name: "Google" }).elements()).toHaveLength(0);
  });

  it("binds an unbound key with Google sign-in, using the key's bind nonce", async () => {
    setup({ ...connectedAs("member"), state: "unbound", identity: null, permissions: null });
    await using _ = await render(<MessagingSettingsPanel />);
    await userEvent.click(page.getByRole("button", { name: "Google" }));
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: { _tag: "bindGoogle", idToken: "token-for-bind-nonce" },
    });
  });

  it("replaces the server's key only once confirmed", async () => {
    setup(connectedAs("member"));
    await using _ = await render(<MessagingSettingsPanel />);
    await userEvent.click(page.getByRole("button", { name: "Replace key" }));
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByText("Replace this server's key?")).toBeVisible();
    await expect
      .element(dialog.getByText(/Ping webhook URLs made on this computer will stop working/))
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(state.run).not.toHaveBeenCalled();
    await expect.element(dialog).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Replace key" }));
    await userEvent.click(
      page.getByRole("alertdialog").getByRole("button", { name: "Replace key" }),
    );
    expect(state.run).toHaveBeenCalledWith({ environmentId, input: {} });
  });

  it("connects a signed-in server to TruSphere with Google when relay trust isn't available, and says why the last try failed", async () => {
    setup(
      {
        ...connectedAs("member"),
        truSphereBinding: {
          state: "not-bound",
          expiresAt: null,
          lastFailure: { reason: "refused", status: 403, code: "KEV_ID_TOKEN_INVALID" },
        },
      },
      { googleClientId: "", truSphereUrl: "https://trusphere.test" },
    );
    const start = "https://trusphere.test/api/v1/auth/relay/start?nonce=n&state=s&return=r";
    state.run.mockImplementation(async () => ({ _tag: "Success", value: { url: start } }));
    await using _ = await render(<MessagingSettingsPanel />);
    const row = page.getByTestId("trusphere-connection");
    await expect.element(row.getByText("Not connected")).toBeVisible();
    await expect.element(row.getByText("KEV_ID_TOKEN_INVALID", { exact: false })).toBeVisible();
    await userEvent.click(row.getByRole("button", { name: "Connect to TruSphere" }));
    expect(state.relayTrust).toHaveBeenCalledWith({ environmentId, input: {} });
    expect(state.run).toHaveBeenCalledWith({
      environmentId,
      input: {
        transport: expect.any(String),
        clientSessionId: expect.any(String),
        truSphereOnly: true,
      },
    });
  });

  it("connects through Messaging first, with no browser sign-in when the relay vouches", async () => {
    setup(
      {
        ...connectedAs("member"),
        truSphereBinding: { state: "expired", expiresAt: 1, lastFailure: null },
      },
      { googleClientId: "", truSphereUrl: "https://trusphere.test" },
    );
    state.relayTrust.mockImplementation(async () => ({
      _tag: "Success",
      value: { connected: true },
    }));
    await using _ = await render(<MessagingSettingsPanel />);
    const row = page.getByTestId("trusphere-connection");
    await userEvent.click(row.getByRole("button", { name: "Connect to TruSphere" }));
    await vi.waitFor(() => expect(state.refreshStatus).toHaveBeenCalled());
    expect(state.relayTrust).toHaveBeenCalledTimes(1);
    expect(state.run).not.toHaveBeenCalled();
    expect(state.openExternal).not.toHaveBeenCalled();
  });

  it("says why relay trust didn't connect, without opening a sign-in", async () => {
    setup(
      {
        ...connectedAs("member"),
        truSphereBinding: { state: "not-bound", expiresAt: null, lastFailure: null },
      },
      { googleClientId: "", truSphereUrl: "https://trusphere.test" },
    );
    const { TeamRelayError } = await import("@t3tools/contracts/teamRelay");
    state.relayTrust.mockImplementation(async () => ({
      _tag: "Failure",
      cause: (await import("effect/Cause")).fail(
        new TeamRelayError({
          reason: "refused",
          detail: "TruSphere refused the connection (RELAY_TRUST_NO_USER).",
        }),
      ),
    }));
    await using _ = await render(<MessagingSettingsPanel />);
    const row = page.getByTestId("trusphere-connection");
    await userEvent.click(row.getByRole("button", { name: "Connect to TruSphere" }));
    await expect.element(row.getByText("RELAY_TRUST_NO_USER", { exact: false })).toBeVisible();
    expect(state.run).not.toHaveBeenCalled();
  });

  it("names who refused the last relay-trust try, with its code", async () => {
    const failing = (
      lastFailure: NonNullable<TeamRelayStatus["truSphereBinding"]>["lastFailure"],
    ) =>
      setup(
        {
          ...connectedAs("member"),
          truSphereBinding: { state: "not-bound", expiresAt: null, lastFailure },
        },
        { googleClientId: "", truSphereUrl: "https://trusphere.test" },
      );
    failing({ reason: "refused", status: 403, code: "ATTEST_GUEST", step: "relay" });
    {
      await using _ = await render(<MessagingSettingsPanel />);
      await expect
        .element(
          page.getByText(
            "The last try failed: Ping wouldn't vouch for this server (ATTEST_GUEST).",
          ),
        )
        .toBeVisible();
    }
    failing({ reason: "unreachable", step: "relay" });
    {
      await using _ = await render(<MessagingSettingsPanel />);
      await expect
        .element(page.getByText("The last try failed: Ping couldn't be reached."))
        .toBeVisible();
    }
    failing({ reason: "refused", status: 503, code: "RELAY_TRUST_DISABLED" });
    {
      await using _ = await render(<MessagingSettingsPanel />);
      await expect
        .element(
          page.getByText("The last try failed: TruSphere refused it (RELAY_TRUST_DISABLED)."),
        )
        .toBeVisible();
    }
    failing({ reason: "no-trusphere-url" });
    {
      await using _ = await render(<MessagingSettingsPanel />);
      await expect
        .element(page.getByText("The last try failed: no TruSphere URL was set."))
        .toBeVisible();
    }
  });

  it("shows a TruSphere connection that works, with when it expires", async () => {
    setup(
      {
        ...connectedAs("member"),
        truSphereBinding: {
          state: "bound",
          expiresAt: Date.UTC(2030, 0, 15),
          lastFailure: null,
        },
      },
      { truSphereUrl: "https://trusphere.test" },
    );
    await using _ = await render(<MessagingSettingsPanel />);
    const row = page.getByTestId("trusphere-connection");
    await expect.element(row.getByText("Connected")).toBeVisible();
    await expect.element(row.getByText("2030", { exact: false })).toBeVisible();
  });

  it("links a connected person to Messaging for people and org admin", async () => {
    setup(connectedAs("admin"));
    await using _ = await render(<MessagingSettingsPanel />);
    await expect.element(page.getByRole("link", { name: "Open Ping" })).toBeVisible();
    expect(page.getByText("Org settings").elements()).toHaveLength(0);
  });
});
