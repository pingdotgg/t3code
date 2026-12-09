import {
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthAdministrativeClientScopes,
  AuthRelayConfigureScope,
  EnvironmentId,
  type EnvironmentCloudLinkStateResult,
} from "@t3tools/contracts";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  RelayEnvironmentLinkLimitExceededError,
  type RelayManagedEndpointProviderKind,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, type Atom } from "effect/reactivity";
import { useLayoutEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";

const testState = vi.hoisted(() => ({
  scopes: new Set<string>(),
  snapshot: null as EnvironmentCloudLinkStateResult | null,
  renderedSnapshot: null as EnvironmentCloudLinkStateResult | null,
  relayProviderKind: null as RelayManagedEndpointProviderKind | null,
  registrationId: null as string | null,
  deregister: vi.fn(),
  getToken: vi.fn<() => Promise<string | null>>(),
  link: vi.fn(),
  unlink: vi.fn(),
  preferences: vi.fn(),
  refreshDiscovery: vi.fn(),
  refreshLink: vi.fn(),
  toast: vi.fn(),
  discoveryAtom: null as unknown as Atom.Writable<{
    readonly environments: ReadonlyMap<string, { readonly environment: object }>;
  }>,
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => ({
    environments: new Map(
      testState.relayProviderKind === null
        ? []
        : [
            [
              "service",
              {
                environment: {
                  environmentId: "service",
                  endpoint: { providerKind: testState.relayProviderKind },
                  ...(testState.registrationId === null
                    ? {}
                    : { registrationId: testState.registrationId }),
                },
              },
            ],
          ],
    ),
  })) as never,
}));
vi.mock(import("@clerk/react"), async (original) => ({
  ...(await original()),
  useAuth: (() => ({ getToken: testState.getToken, isSignedIn: true })) as never,
}));
vi.mock(import("../components/ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: testState.toast } as never };
});
vi.mock(import("../state/relay"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  testState.discoveryAtom = Atom.make<{
    readonly environments: ReadonlyMap<string, { readonly environment: object }>;
  }>({ environments: new Map() }).pipe(Atom.keepAlive);
  return {
    ...actual,
    relayEnvironmentDiscovery: {
      ...actual.relayEnvironmentDiscovery,
      refresh: testState.refreshDiscovery,
      // Read only through the registry, never by the render-time hook mock above.
      stateValueAtom: testState.discoveryAtom,
    } as never,
  };
});
vi.mock(import("../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: (_environmentId, scope) => testState.scopes.has(scope),
  readEnvironmentCanConfigureRelay: () => testState.scopes.has(AuthRelayConfigureScope),
}));
vi.mock(import("../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("./linkEnvironmentAtoms"), async (original) => ({
  ...(await original()),
  linkEnvironment: testState.link as never,
  unlinkEnvironment: testState.unlink as never,
  updateEnvironmentPreferences: testState.preferences as never,
}));
vi.mock(import("./cloudLinkState"), async (original) => ({
  ...(await original()),
  readCachedCloudLinkState: () => testState.snapshot,
  useCloudLinkState: ((environmentId: EnvironmentId | null) => ({
    target: environmentId === null ? null : { environmentId },
    data: testState.renderedSnapshot,
    error: null,
    isPending: false,
    refresh: testState.refreshLink,
  })) as never,
}));
vi.mock(import("./managedRelayState"), async (original) => ({
  ...(await original()),
  deregisterManagedRelayEnvironmentCommand: testState.deregister as never,
  refreshManagedTunnelUsage: () => undefined,
}));
vi.mock(import("./publicConfig"), async (original) => ({
  ...(await original()),
  resolveRelayClerkTokenOptions: () => ({}) as never,
}));

import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { CloudEnvironmentLinkError } from "./linkEnvironment";
import {
  useCloudLinkController,
  type CloudLinkDesiredState,
  type CloudLinkReconcileOptions,
} from "./useCloudLinkController";

const target = { environmentId: EnvironmentId.make("service") };
const linkedState: EnvironmentCloudLinkStateResult = {
  linked: true,
  cloudUserId: "account-1",
  relayUrl: "https://relay.example.com",
  relayIssuer: "https://relay.example.com",
  managedTunnelActive: true,
  publishAgentActivity: false,
};

type Controller = ReturnType<typeof useCloudLinkController>;

function ControllerProbe({ onRender }: { onRender: (controller: Controller) => void }) {
  const value = useCloudLinkController(target.environmentId);
  useLayoutEffect(() => {
    onRender(value);
  });
  return null;
}

async function mountController() {
  let controller: Controller | null = null;
  const probe = () => (
    <ControllerProbe
      onRender={(value) => {
        controller = value;
      }}
    />
  );
  const screen = await render(probe());
  return Object.assign(screen, {
    // Object.assign would copy a getter's value once, so read the latest render through a function.
    controller: () => controller,
    rerenderProbe: () => screen.rerender(probe()),
    async reconcile(desired: CloudLinkDesiredState, options?: CloudLinkReconcileOptions) {
      let result: boolean | null = null;
      await act(async () => {
        if (controller === null) throw new Error("Controller is not mounted.");
        result = await controller.reconcileCloudState(desired, options);
      });
      return result;
    },
  });
}

function expectNoMutations() {
  expect(testState.link).not.toHaveBeenCalled();
  expect(testState.unlink).not.toHaveBeenCalled();
  expect(testState.preferences).not.toHaveBeenCalled();
}

function signIn(accountId = "account-1") {
  appAtomRegistry.set(managedRelaySessionAtom, {
    accountId,
    readClerkToken: () => Effect.succeed("clerk-token"),
  });
}

const toastTitles = () => testState.toast.mock.calls.map(([toast]) => toast.title);

function setup() {
  testState.scopes = new Set(AuthAdministrativeClientScopes);
  testState.snapshot = linkedState;
  testState.renderedSnapshot = linkedState;
  testState.relayProviderKind = null;
  testState.registrationId = null;
  appAtomRegistry.set(managedRelaySessionAtom, null);
  appAtomRegistry.set(testState.discoveryAtom, { environments: new Map() });
  testState.getToken.mockReset().mockResolvedValue("clerk-token");
  for (const command of [
    testState.link,
    testState.unlink,
    testState.preferences,
    testState.refreshDiscovery,
    testState.deregister,
  ]) {
    command.mockReset().mockResolvedValue(AsyncResult.success({}));
  }
  testState.refreshLink.mockReset();
  testState.toast.mockReset();
  return vi.spyOn(console, "error").mockImplementation(() => undefined);
}

describe("useCloudLinkController", () => {
  it.each([AuthRelayReadScope, AuthRelayWriteScope])(
    "does not mutate without %s, even with a cached link snapshot",
    async (scope) => {
      using _setup = setup();
      await using screen = await mountController();
      testState.scopes.delete(scope);

      expect(await screen.reconcile({ managedTunnel: true, publish: true })).toBe(false);
      expect(testState.getToken).not.toHaveBeenCalled();
      expectNoMutations();
    },
  );

  it("does not interpret unavailable link state as an unlinked environment", async () => {
    using _setup = setup();
    testState.snapshot = null;
    await using screen = await mountController();

    expect(await screen.reconcile({ managedTunnel: false, publish: true })).toBe(false);
    expect(testState.getToken).not.toHaveBeenCalled();
    expectNoMutations();
  });

  it("still lets an authorized user unlink when the cloud token is unavailable", async () => {
    using _setup = setup();
    await using screen = await mountController();
    testState.getToken.mockRejectedValueOnce(new Error("Cloud sign-in unavailable"));

    expect(await screen.reconcile({ managedTunnel: false, publish: false })).toBe(false);
    expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target });
    expect(testState.deregister).not.toHaveBeenCalled();
    expect(toastTitles()).toEqual(["Disconnected here only"]);
    expect(testState.link).not.toHaveBeenCalled();
    expect(testState.preferences).not.toHaveBeenCalled();
  });

  it("asks before the last option goes off and changes nothing until confirmed", async () => {
    using _setup = setup();
    signIn();
    testState.relayProviderKind = "cloudflare_tunnel";
    testState.registrationId = "registration-1";
    testState.deregister.mockResolvedValueOnce(AsyncResult.success({ outcome: "removed" }));
    const answer = Promise.withResolvers<boolean>();
    const confirmAccountRemoval = vi.fn(() => answer.promise);
    await using screen = await mountController();

    const pending = screen.reconcile(
      { managedTunnel: false, publish: false },
      { confirmAccountRemoval },
    );
    await vi.waitFor(() => expect(confirmAccountRemoval).toHaveBeenCalledOnce());
    expect(confirmAccountRemoval).toHaveBeenCalledWith({
      accountId: "account-1",
      environment: expect.objectContaining({ registrationId: "registration-1" }),
    });
    expect(testState.unlink).not.toHaveBeenCalled();
    expect(testState.deregister).not.toHaveBeenCalled();

    answer.resolve(true);
    expect(await pending).toBe(false);
    expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target });
    expect(testState.deregister).toHaveBeenCalledExactlyOnceWith({
      accountId: "account-1",
      environment: expect.objectContaining({ registrationId: "registration-1" }),
    });
    expect(toastTitles()).toEqual(["Server deregistered"]);
  });

  it("makes no calls when the confirmation is cancelled", async () => {
    using _setup = setup();
    signIn();
    testState.registrationId = "registration-1";
    testState.relayProviderKind = "cloudflare_tunnel";
    await using screen = await mountController();

    expect(
      await screen.reconcile(
        { managedTunnel: false, publish: false },
        { confirmAccountRemoval: () => Promise.resolve(false) },
      ),
    ).toBe(false);
    expectNoMutations();
    expect(testState.deregister).not.toHaveBeenCalled();
    expect(testState.toast).not.toHaveBeenCalled();
  });

  it("changes nothing when the listed registration is replaced before confirmation", async () => {
    using _setup = setup();
    signIn();
    testState.relayProviderKind = "cloudflare_tunnel";
    testState.registrationId = "registration-1";
    await using screen = await mountController();

    const result = await screen.reconcile(
      { managedTunnel: false, publish: false },
      {
        confirmAccountRemoval: () => {
          // Another device re-adds the server while the dialog is open. Only the registry sees
          // it; the hook's render-time list still says registration-1.
          appAtomRegistry.set(testState.discoveryAtom, {
            environments: new Map([
              [
                "service",
                {
                  environment: {
                    environmentId: "service",
                    endpoint: { providerKind: "cloudflare_tunnel" },
                    registrationId: "registration-2",
                  },
                },
              ],
            ]),
          });
          return Promise.resolve(true);
        },
      },
    );
    expect(result).toBe(false);
    expectNoMutations();
    expect(testState.deregister).not.toHaveBeenCalled();
    expect(toastTitles()).toEqual(["Server was added again"]);
  });

  it("changes nothing when the account switches before confirmation", async () => {
    using _setup = setup();
    signIn();
    testState.relayProviderKind = "cloudflare_tunnel";
    testState.registrationId = "registration-1";
    await using screen = await mountController();

    const result = await screen.reconcile(
      { managedTunnel: false, publish: false },
      {
        confirmAccountRemoval: () => {
          signIn("account-2");
          return Promise.resolve(true);
        },
      },
    );
    expect(result).toBe(false);
    expectNoMutations();
    expect(testState.deregister).not.toHaveBeenCalled();
    expect(toastTitles()).toEqual([
      "The T3 Connect account changed before the server was deregistered.",
    ]);
  });

  it("does not ask when only one of two options goes off", async () => {
    using _setup = setup();
    signIn();
    testState.registrationId = "registration-1";
    testState.snapshot = { ...linkedState, publishAgentActivity: true };
    const confirmAccountRemoval = vi.fn(() => Promise.resolve(true));
    await using screen = await mountController();

    await screen.reconcile({ managedTunnel: false, publish: true }, { confirmAccountRemoval });
    expect(confirmAccountRemoval).not.toHaveBeenCalled();
    expect(testState.unlink).not.toHaveBeenCalled();
    expect(testState.deregister).not.toHaveBeenCalled();
  });

  it.each([
    { name: "no registration id", registrationId: null, accountId: "account-1" },
    { name: "a different account", registrationId: "registration-1", accountId: "account-2" },
  ])("disconnects locally without asking with $name", async ({ registrationId, accountId }) => {
    using _setup = setup();
    signIn(accountId);
    testState.relayProviderKind = "cloudflare_tunnel";
    testState.registrationId = registrationId;
    const confirmAccountRemoval = vi.fn(() => Promise.resolve(true));
    await using screen = await mountController();

    expect(
      await screen.reconcile({ managedTunnel: false, publish: false }, { confirmAccountRemoval }),
    ).toBe(false);
    expect(confirmAccountRemoval).not.toHaveBeenCalled();
    expect(testState.unlink).toHaveBeenCalledOnce();
    expect(testState.deregister).not.toHaveBeenCalled();
    expect(toastTitles()).toEqual(["Disconnected here only"]);
  });

  it.each([
    {
      name: "a stale registration",
      result: AsyncResult.success({ outcome: "stale" }),
      title: "Server was added again",
    },
    {
      name: "a refused removal",
      result: AsyncResult.failure(
        Cause.fail(
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "unlink relay environment",
            cause: null,
            status: 403,
          }),
        ),
      ),
      title: "Disconnected here only",
    },
  ])("keeps the local disconnect done after $name", async ({ result, title }) => {
    using _setup = setup();
    signIn();
    testState.relayProviderKind = "cloudflare_tunnel";
    testState.registrationId = "registration-1";
    testState.deregister.mockResolvedValueOnce(result);
    await using screen = await mountController();

    expect(
      await screen.reconcile(
        { managedTunnel: false, publish: false },
        { confirmAccountRemoval: () => Promise.resolve(true) },
      ),
    ).toBe(false);
    expect(testState.unlink).toHaveBeenCalledOnce();
    expect(testState.deregister).toHaveBeenCalledOnce();
    expect(toastTitles()).toEqual([title]);
    expect(screen.controller()?.operationError).toBeNull();
  });

  it("reports a relay tunnel cap refusal as tunnelLimit instead of an error", async () => {
    using _setup = setup();
    testState.snapshot = { ...linkedState, linked: false, managedTunnelActive: false };
    testState.link.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new CloudEnvironmentLinkError({
            message: "environment-links failed",
            cause: new ManagedRelay.ManagedRelayRequestFailedError({
              action: "link relay environment",
              cause: null,
              relayError: new RelayEnvironmentLinkLimitExceededError({
                code: "environment_link_limit_exceeded",
                maxTunnels: 3,
                traceId: "trace-1",
              }),
            }),
          }),
        ),
      ),
    );
    await using screen = await mountController();

    expect(await screen.reconcile({ managedTunnel: true, publish: false })).toBe(false);
    expect(screen.controller()?.tunnelLimit).toBe(3);
    expect(screen.controller()?.operationError).toBeNull();
    expect(testState.toast).not.toHaveBeenCalled();
  });
});
