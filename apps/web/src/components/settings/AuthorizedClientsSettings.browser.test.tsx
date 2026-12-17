import { RegistryContext } from "@effect/atom-react";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { render } from "../../../test/render";
import { AuthorizedClientsHeaderAction, PairingClientsList } from "./AuthorizedClientsSettings";

const localId = EnvironmentId.make("local");
const serviceId = EnvironmentId.make("service");

const state = vi.hoisted(() => ({
  primaryEnvironmentId: null as string | null,
  policiesAtom: null as unknown,
  createPairingCredential: vi.fn(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: (() => state.primaryEnvironmentId) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const [actual, { Atom }] = await Promise.all([original(), import("effect/reactivity")]);
  const policiesAtom = Atom.make<ReadonlyMap<string, ManagedPolicySummary>>(new Map());
  state.policiesAtom = policiesAtom;
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: Atom.family((environmentId: EnvironmentId) =>
        Atom.make((get) => {
          const managedPolicy = get(policiesAtom).get(environmentId);
          return managedPolicy === undefined ? undefined : { managedPolicy };
        }),
      ) as never,
    },
  };
});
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
  appAtomRegistry.set(
    state.policiesAtom as Atom.Writable<ReadonlyMap<string, ManagedPolicySummary>>,
    new Map(policies),
  );
}

const renderHeader = (environmentId: EnvironmentId) =>
  render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <AuthorizedClientsHeaderAction
        environmentId={environmentId}
        onPairingLinkCreated={() => {}}
        clientSessions={null}
        isRevokingOtherClients={false}
        onRevokeOtherClients={() => {}}
        delegatableScopes={[]}
      />
    </RegistryContext.Provider>,
  );

describe("AuthorizedClientsHeaderAction", () => {
  const denial = managedCapabilityDenial(remoteClientsOff, "remoteClients")!;

  it("follows the selected service's policy, not the primary's", async () => {
    setup([[serviceId, remoteClientsOff]]);
    await using screen = await renderHeader(serviceId);

    await expect.element(screen.getByRole("group", { name: denial })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Create link" })).toBeDisabled();
  });

  it("creates the link when Enter is pressed in the client label field", async () => {
    setup([]);
    state.createPairingCredential.mockReset();
    state.createPairingCredential.mockReturnValue(new Promise(() => {}));
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <AuthorizedClientsHeaderAction
          environmentId={localId}
          onPairingLinkCreated={() => {}}
          clientSessions={null}
          isRevokingOtherClients={false}
          onRevokeOtherClients={() => {}}
          delegatableScopes={[...AuthStandardClientScopes]}
        />
      </RegistryContext.Provider>,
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

  it("copies with fallback feedback, exposes native share, and auto-opens newly shared links", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    const originalShare = navigator.share;
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    const writeText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    const execCommand = vi.spyOn(document, "execCommand").mockReturnValue(true);
    const pairingLink = {
      id: "link-1",
      subject: "pairing-link",
      label: "Phone",
      scopes: [...AuthStandardClientScopes],
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    const credentials = new Map([["link-1", "PAIRINGTOKEN123"]]);
    try {
      await using screen = await render(
        <PairingClientsList
          servedByEnvironment={false}
          endpointUrl="https://kernel.example.ts.net"
          endpoints={[]}
          defaultEndpointKey={null}
          isLoading={false}
          pairingLinks={[pairingLink]}
          createdPairingCredentials={credentials}
          sharedPairingLinkId={null}
          clientSessions={[]}
          revokingPairingLinkId={null}
          revokingClientSessionId={null}
          onRevokePairingLink={() => {}}
          onRevokeClientSession={() => {}}
          canRevoke={true}
        />,
      );

      // Re-render when sharedPairingLinkId arrives after the row has already mounted.
      await screen.rerender(
        <PairingClientsList
          servedByEnvironment={false}
          endpointUrl="https://kernel.example.ts.net"
          endpoints={[]}
          defaultEndpointKey={null}
          isLoading={false}
          pairingLinks={[pairingLink]}
          createdPairingCredentials={credentials}
          sharedPairingLinkId="link-1"
          clientSessions={[]}
          revokingPairingLinkId={null}
          revokingClientSessionId={null}
          onRevokePairingLink={() => {}}
          onRevokeClientSession={() => {}}
          canRevoke={true}
        />,
      );

      await screen.getByRole("button", { name: "Copy link" }).click();
      await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(execCommand).toHaveBeenCalledWith("copy");

      await screen.getByRole("button", { name: "Share" }).nth(1).click();
      await vi.waitFor(() => expect(share).toHaveBeenCalledTimes(1));
      expect(share).toHaveBeenCalledWith({
        title: "Phone",
        url: expect.stringContaining("PAIRINGTOKEN123"),
      });
    } finally {
      writeText.mockRestore();
      execCommand.mockRestore();
      Object.defineProperty(navigator, "share", { value: originalShare, configurable: true });
    }
  });
});

describe("PairingClientsList", () => {
  const pairingLink = {
    id: "link-1",
    scopes: [...AuthStandardClientScopes],
    subject: "subject",
    createdAt: "2026-01-01T00:00:00.000Z",
    // Far enough out that the row never expires mid-test.
    expiresAt: "2999-01-01T00:00:00.000Z",
  };

  const renderList = (options: { endpointUrl: string | null; shareOpen: boolean }) =>
    render(
      <PairingClientsList
        servedByEnvironment={false}
        endpointUrl={options.endpointUrl}
        endpoints={[]}
        defaultEndpointKey={null}
        isLoading={false}
        pairingLinks={[pairingLink]}
        createdPairingCredentials={new Map([[pairingLink.id, "PAIRCODE"]])}
        sharedPairingLinkId={options.shareOpen ? pairingLink.id : null}
        clientSessions={[]}
        revokingPairingLinkId={null}
        revokingClientSessionId={null}
        onRevokePairingLink={() => {}}
        onRevokeClientSession={() => {}}
        canRevoke
      />,
    );

  it("confirms a copied pairing code on the button", async () => {
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await using screen = await renderList({ endpointUrl: null, shareOpen: false });

    await screen.getByRole("button", { name: "Copy code" }).click();

    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(write).toHaveBeenCalledWith("PAIRCODE");
  });

  it("confirms only the button whose value was copied", async () => {
    using _write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await using screen = await renderList({
      endpointUrl: "http://192.168.1.5:3773",
      shareOpen: true,
    });

    await screen.getByRole("button", { name: "Copy link" }).click();

    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy code only" })).toBeVisible();
  });
});
