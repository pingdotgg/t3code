import {
  AuthRelayReadScope,
  AuthRelayWriteScope,
  AuthAdministrativeClientScopes,
  AuthRelayConfigureScope,
  EnvironmentId,
  type EnvironmentCloudLinkStateResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useLayoutEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";

const testState = vi.hoisted(() => ({
  scopes: new Set<string>(),
  renderedSnapshot: null as EnvironmentCloudLinkStateResult | null,
  // What the link state atom holds when a command runs, which can be ahead of the render.
  cachedSnapshot: null as EnvironmentCloudLinkStateResult | null,
  link: vi.fn(),
  unlink: vi.fn(),
  setRemoteAccess: vi.fn(),
  refreshDiscovery: vi.fn(),
  refreshLink: vi.fn(),
  toast: vi.fn(),
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => ({ environments: new Map() })) as never,
}));
vi.mock(import("@clerk/react"), async (original) => ({
  ...(await original()),
  useAuth: (() => ({ isSignedIn: true })) as never,
}));
vi.mock(import("../components/ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: testState.toast } as never };
});
vi.mock(import("../state/relay"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    relayEnvironmentDiscovery: {
      ...actual.relayEnvironmentDiscovery,
      refresh: testState.refreshDiscovery,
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
  setRemoteAccess: testState.setRemoteAccess as never,
}));
vi.mock(import("./cloudLinkState"), async (original) => ({
  ...(await original()),
  useCloudLinkState: ((environmentId: EnvironmentId | null) => ({
    target: environmentId === null ? null : { environmentId },
    data: testState.renderedSnapshot,
    error: null,
    isPending: false,
    refresh: testState.refreshLink,
  })) as never,
  readCachedCloudLinkState: (() => testState.cachedSnapshot) as never,
}));
vi.mock(import("./publicConfig"), async (original) => ({
  ...(await original()),
  resolveRelayClerkTokenOptions: () => ({}) as never,
}));

import { useCloudLinkController, type CloudLinkDesiredState } from "./useCloudLinkController";

const target = { environmentId: EnvironmentId.make("service") };
const linkedState: EnvironmentCloudLinkStateResult = {
  linked: true,
  remoteAccess: true,
  tunnel: { status: "ready", hostname: "service.example.com" },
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
  const screen = await render(
    <ControllerProbe
      onRender={(value) => {
        controller = value;
      }}
    />,
  );
  return Object.assign(screen, {
    // Object.assign would copy a getter's value once, so read the latest render through a function.
    controller: () => controller,
    async reconcile(desired: CloudLinkDesiredState) {
      let succeeded = false;
      await act(async () => {
        if (controller === null) throw new Error("Controller is not mounted.");
        succeeded = await controller.reconcileCloudState(desired);
      });
      return succeeded;
    },
  });
}

function expectNoMutations() {
  expect(testState.link).not.toHaveBeenCalled();
  expect(testState.unlink).not.toHaveBeenCalled();
  expect(testState.setRemoteAccess).not.toHaveBeenCalled();
}

function setup() {
  testState.scopes = new Set(AuthAdministrativeClientScopes);
  testState.renderedSnapshot = linkedState;
  testState.cachedSnapshot = linkedState;
  for (const command of [
    testState.link,
    testState.unlink,
    testState.setRemoteAccess,
    testState.refreshDiscovery,
  ]) {
    command.mockReset().mockResolvedValue(AsyncResult.success(null));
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
      expectNoMutations();
    },
  );

  it("lets an authorized user unlink", async () => {
    using _setup = setup();
    await using screen = await mountController();

    expect(await screen.reconcile({ managedTunnel: false, publish: false })).toBe(true);
    expect(testState.unlink).toHaveBeenCalledExactlyOnceWith({ target });
    expect(testState.link).not.toHaveBeenCalled();
    expect(testState.setRemoteAccess).not.toHaveBeenCalled();
  });

  it("does not link before the link state has been read", async () => {
    using _setup = setup();
    testState.renderedSnapshot = null;
    testState.cachedSnapshot = null;
    await using screen = await mountController();

    expect(await screen.reconcile({ managedTunnel: false, publish: true })).toBe(false);
    expect(await screen.reconcile({ managedTunnel: true, publish: true })).toBe(false);
    expectNoMutations();
    expect(testState.toast).toHaveBeenCalled();
  });

  it("decides from the link state as now read, not as last rendered", async () => {
    using _setup = setup();
    // The state landed after the last render: linked with remote access on.
    testState.renderedSnapshot = null;
    await using screen = await mountController();

    expect(await screen.reconcile({ managedTunnel: false, publish: true })).toBe(true);
    expect(testState.setRemoteAccess).toHaveBeenCalledExactlyOnceWith({ target, enabled: false });
    expect(testState.link).not.toHaveBeenCalled();
  });
});
