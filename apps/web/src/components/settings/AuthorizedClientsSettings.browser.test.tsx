import {
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentId,
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { AuthorizedClientsHeaderAction, PairingClientsList } from "./AuthorizedClientsSettings";

const localId = EnvironmentId.make("local");
const serviceId = EnvironmentId.make("service");

const state = vi.hoisted(() => ({
  primaryEnvironmentId: null as string | null,
  policies: new Map<string, unknown>(),
  createPairingCredential: vi.fn(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: (() => state.primaryEnvironmentId) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map(
      [...state.policies].map(([environmentId, managedPolicy]) => [
        environmentId,
        { managedPolicy },
      ]),
    )) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.createPairingCredential) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (() => true) as never,
}));

const remoteClientsOff: ManagedPolicySummary = {
  organization: "Example Corp",
  lockedSettings: [],
  limits: { clients: ["desktop"] },
};

function setup(policies: ReadonlyArray<readonly [EnvironmentId, ManagedPolicySummary]>) {
  state.primaryEnvironmentId = localId;
  state.policies = new Map(policies);
}

const renderHeader = (environmentId: EnvironmentId) =>
  render(
    <AuthorizedClientsHeaderAction
      environmentId={environmentId}
      onPairingLinkCreated={() => {}}
      clientSessions={null}
      isRevokingOtherClients={false}
      onRevokeOtherClients={() => {}}
      delegatableScopes={[]}
    />,
  );

describe("AuthorizedClientsHeaderAction", () => {
  const denial = managedCapabilityDenial(remoteClientsOff, "remoteClients")!;

  it("follows the selected service's policy, not the primary's", async () => {
    setup([[serviceId, remoteClientsOff]]);
    await using screen = await renderHeader(serviceId);

    await expect.element(screen.getByRole("group", { name: denial })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Create link" })).toBeDisabled();
  });

  it("leaves pairing open on an unmanaged service when the primary is managed", async () => {
    setup([[localId, remoteClientsOff]]);
    await using screen = await renderHeader(serviceId);

    await expect.element(screen.getByRole("button", { name: "Create link" })).toBeEnabled();
    expect(screen.getByRole("group", { name: denial }).query()).toBeNull();
  });

  it("creates the link when Enter is pressed in the client label field", async () => {
    setup([]);
    state.createPairingCredential.mockReset();
    state.createPairingCredential.mockReturnValue(new Promise(() => {}));
    await using screen = await render(
      <AuthorizedClientsHeaderAction
        environmentId={localId}
        onPairingLinkCreated={() => {}}
        clientSessions={null}
        isRevokingOtherClients={false}
        onRevokeOtherClients={() => {}}
        delegatableScopes={[...AuthStandardClientScopes]}
      />,
    );
    await screen.getByRole("button", { name: "Create link" }).click();
    const label = screen.getByPlaceholder("e.g. Living room iPad");
    await expect.element(label).toHaveFocus();
    await userEvent.keyboard("iPad{Enter}");

    await vi.waitFor(() => expect(state.createPairingCredential).toHaveBeenCalledTimes(1));
    expect(state.createPairingCredential).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ label: "iPad" }) }),
    );
  });
});

describe("PairingClientsList", () => {
  const session = {
    sessionId: AuthSessionId.make("session-1"),
    subject: "client",
    scopes: [],
    method: "bearer-access-token",
    client: { label: "Living room iPad", deviceType: "tablet" },
    issuedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2026-12-31T00:00:00.000Z",
    lastConnectedAt: null,
    connected: true,
    current: false,
  } as const;

  const renderList = (isLoading: boolean, clientSessions: ReadonlyArray<typeof session>) =>
    render(
      <PairingClientsList
        servedByEnvironment
        endpointUrl={null}
        endpoints={[]}
        defaultEndpointKey={null}
        isLoading={isLoading}
        pairingLinks={[]}
        createdPairingCredentials={new Map()}
        sharedPairingLinkId={null}
        clientSessions={clientSessions}
        revokingPairingLinkId={null}
        revokingClientSessionId={null}
        onRevokePairingLink={() => {}}
        onRevokeClientSession={() => {}}
        canRevoke={false}
      />,
    );

  it("shows a loading status instead of a blank or empty list while pending", async () => {
    await using screen = await renderList(true, []);

    await expect.element(screen.getByText("Loading clients…")).toBeVisible();
    expect(screen.getByText("No pairing links or client sessions.").query()).toBeNull();
  });

  it("says the list is empty once an empty snapshot arrives", async () => {
    await using screen = await renderList(false, []);

    await expect.element(screen.getByText("No pairing links or client sessions.")).toBeVisible();
    expect(screen.getByText("Loading clients…").query()).toBeNull();
  });

  it("shows client rows once a populated snapshot arrives", async () => {
    await using screen = await renderList(false, [session]);

    await expect.element(screen.getByText("Living room iPad")).toBeVisible();
    expect(screen.getByText("Loading clients…").query()).toBeNull();
  });
});
