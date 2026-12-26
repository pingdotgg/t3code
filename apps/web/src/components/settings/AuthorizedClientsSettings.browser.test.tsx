import { RegistryContext } from "@effect/atom-react";
import type { AccessEnvironment } from "@t3tools/client-runtime/access-matrix";
import { environmentAccessLists } from "@t3tools/client-runtime/environment-access";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  managedCapabilityDenial,
  type ManagedPolicySummary,
} from "@t3tools/contracts/managedPolicy";
import * as DateTime from "effect/DateTime";
import type * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { act, fakeTimers, render } from "../../../test/render";
import { AccessClientsSettings } from "./AccessClientsSettings";
import { CreatePairingLink, PairingLinkListRow } from "./AuthorizedClientsSettings";

const localId = EnvironmentId.make("local");
const serviceId = EnvironmentId.make("service");

const state = vi.hoisted(() => ({
  primaryEnvironmentId: null as string | null,
  policiesAtom: null as unknown,
  accessEnvironmentsAtom: null as unknown,
  createPairingCredential: vi.fn(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: [] })) as never,
  usePrimaryEnvironmentId: (() => state.primaryEnvironmentId) as never,
}));
vi.mock(import("./accessEnvironments"), async (original) => {
  const [actual, { Atom }] = await Promise.all([original(), import("effect/reactivity")]);
  const accessEnvironmentsAtom = Atom.make<ReadonlyArray<AccessEnvironment>>([]);
  state.accessEnvironmentsAtom = accessEnvironmentsAtom;
  return {
    ...actual,
    accessEnvironmentsAtom,
  };
});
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

function setup(
  policies: ReadonlyArray<readonly [EnvironmentId, ManagedPolicySummary]> = [],
  environments: ReadonlyArray<AccessEnvironment> = [],
) {
  state.primaryEnvironmentId = localId;
  state.createPairingCredential.mockReset();
  appAtomRegistry.set(
    state.policiesAtom as Atom.Writable<ReadonlyMap<string, ManagedPolicySummary>>,
    new Map(policies),
  );
  appAtomRegistry.set(
    state.accessEnvironmentsAtom as Atom.Writable<ReadonlyArray<AccessEnvironment>>,
    environments,
  );
}

const renderHeader = (environmentId: EnvironmentId) =>
  render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <CreatePairingLink
        environmentId={environmentId}
        onPairingLinkCreated={() => {}}
        delegatableScopes={[]}
      />
    </RegistryContext.Provider>,
  );

describe("CreatePairingLink", () => {
  const denial = managedCapabilityDenial(remoteClientsOff, "remoteClients")!;

  it("follows the selected service's policy, not the primary's", async () => {
    setup([[serviceId, remoteClientsOff]]);
    await using screen = await renderHeader(serviceId);

    await expect.element(screen.getByRole("group", { name: denial })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Create link" })).toBeDisabled();
  });

  it("creates the link when Enter is pressed in the client label field", async () => {
    setup([]);
    state.createPairingCredential.mockReturnValue(new Promise(() => {}));
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <CreatePairingLink
          environmentId={localId}
          onPairingLinkCreated={() => {}}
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
});

describe("PairingLinkListRow", () => {
  const pairingLink = {
    id: "link-1",
    scopes: [...AuthStandardClientScopes],
    subject: "subject",
    createdAt: "2026-01-01T00:00:00.000Z",
    // Far enough out that the row never expires mid-test.
    expiresAt: "2999-01-01T00:00:00.000Z",
  };

  const row = (options: { endpointUrl: string | null; shareOpen: boolean }) => (
    <PairingLinkListRow
      environmentId={localId}
      servedByEnvironment={false}
      endpointUrl={options.endpointUrl}
      endpoints={[]}
      defaultEndpointKey={null}
      pairingLink={pairingLink}
      credential="PAIRCODE"
      defaultShareOpen={options.shareOpen}
      revokingPairingLinkId={null}
      onRevoke={() => {}}
      canRevoke
    />
  );
  const renderRow = (options: { endpointUrl: string | null; shareOpen: boolean }) =>
    render(row(options));

  it("confirms a copied pairing code on the button", async () => {
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await using screen = await renderRow({ endpointUrl: null, shareOpen: false });

    await screen.getByRole("button", { name: "Copy code" }).click();

    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(write).toHaveBeenCalledWith("PAIRCODE");
  });

  it("confirms only the button whose value was copied", async () => {
    using _write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await using screen = await renderRow({
      endpointUrl: "http://192.168.1.5:3773",
      shareOpen: true,
    });

    await screen.getByRole("button", { name: "Copy link" }).click();

    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Copy code only" })).toBeVisible();
  });

  it("opens the share panel once a mounted row becomes the new link and copies without the Clipboard API", async () => {
    using _write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    using execCommand = vi.spyOn(document, "execCommand").mockReturnValue(true);
    const options = { endpointUrl: "http://192.168.1.5:3773", shareOpen: false };
    await using screen = await renderRow(options);
    await expect.element(screen.getByRole("button", { name: "Copy link" })).not.toBeInTheDocument();

    await screen.rerender(row({ ...options, shareOpen: true }));
    await screen.getByRole("button", { name: "Copy link" }).click();

    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    expect(execCommand).toHaveBeenCalledWith("copy");
  });
});

describe("AccessClientsSettings", () => {
  const linkEnvironment = (
    expiresAt: string,
    overrides: Partial<AccessEnvironment> = {},
  ): AccessEnvironment => ({
    environmentId: localId,
    label: "Mac",
    machine: "laptop",
    online: true,
    read: "ready",
    failure: null,
    retrying: false,
    canWrite: true,
    canCreateLink: true,
    approvalRequired: true,
    scopes: [...AuthStandardClientScopes],
    lists: environmentAccessLists({
      pairingLinks: [
        {
          id: "link-1",
          scopes: [...AuthStandardClientScopes],
          subject: "one-time-token",
          createdAt: DateTime.makeUnsafe("2026-12-26T10:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe(expiresAt),
        },
      ],
      clientSessions: [],
      connectDevices: [],
    }),
    ...overrides,
  });

  const setEnvironments = (environments: ReadonlyArray<AccessEnvironment>) => {
    appAtomRegistry.set(
      state.accessEnvironmentsAtom as Atom.Writable<ReadonlyArray<AccessEnvironment>>,
      environments,
    );
  };

  it("replaces an open pairing link dialog with its expired notice as soon as it expires", async () => {
    using _timers = fakeTimers({ now: Date.parse("2026-12-26T10:00:00.000Z") });
    setup([], [linkEnvironment("2026-12-26T10:00:06.000Z")]);
    await using screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <AccessClientsSettings
          environmentId={localId}
          onOpenRequest={() => {}}
          onCreateLink={() => {}}
          sharing={{
            newestLinkId: "link-1",
            credentials: new Map([["link-1", "ABCD-EFGH"]]),
            servedByEnvironment: false,
            endpointUrl: null,
            endpoints: [],
            defaultEndpointKey: null,
          }}
        />
      </RegistryContext.Provider>,
    );

    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("button", { name: "Copy code" })).toBeVisible();
    await expect.element(screen.getByText("Pairing link open")).toBeVisible();

    await act(() => vi.advanceTimersByTime(6_000));

    await expect
      .element(dialog.getByText("This pairing link has been used, revoked, or has expired."))
      .toBeVisible();
    await expect.element(screen.getByText("Pairing link open")).not.toBeInTheDocument();
  });

  it("expires an open pairing link dialog even after its environment stops answering", async () => {
    using _timers = fakeTimers({ now: Date.parse("2026-12-26T10:00:00.000Z") });
    setup([], [linkEnvironment("2026-12-26T10:00:06.000Z")]);
    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <AccessClientsSettings
          environmentId={localId}
          onOpenRequest={() => {}}
          onCreateLink={() => {}}
          sharing={{
            newestLinkId: "link-1",
            credentials: new Map([["link-1", "ABCD-EFGH"]]),
            servedByEnvironment: false,
            endpointUrl: null,
            endpoints: [],
            defaultEndpointKey: null,
          }}
        />
      </RegistryContext.Provider>,
    );

    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("button", { name: "Copy code" })).toBeVisible();

    await act(() => {
      setEnvironments([
        linkEnvironment("2026-12-26T10:00:06.000Z", {
          read: "pending",
          lists: null,
        }),
      ]);
    });
    await expect
      .element(dialog.getByText("It may have been used already. This connection can't tell."))
      .toBeVisible();

    await act(() => vi.advanceTimersByTime(6_000));

    await expect
      .element(dialog.getByText("This pairing link has been used, revoked, or has expired."))
      .toBeVisible();
  });
});
