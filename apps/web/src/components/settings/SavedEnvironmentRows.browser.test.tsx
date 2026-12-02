import { EnvironmentId, type EnvironmentCloudLinkStateResult } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { useCloudLinkState } from "~/cloud/cloudLinkState";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../../test/render";
import { CloudLinkRow } from "./SavedEnvironmentRows";

const server = vi.hoisted(() => ({
  managedTunnelActive: false,
  started: 0,
  interrupted: 0,
  answer: Promise.resolve(),
}));

function setup() {
  server.managedTunnelActive = false;
  server.started = 0;
  server.interrupted = 0;
  server.answer = Promise.resolve();
}

vi.mock(import("~/connection/runtime"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const Layer = await import("effect/Layer");
  return { ...(await original()), connectionAtomRuntime: Atom.runtime(Layer.empty) as never };
});
vi.mock(import("~/cloud/linkEnvironment"), async (original) => {
  const Effect = await import("effect/Effect");
  return {
    ...(await original()),
    readCloudLinkState: () =>
      Effect.gen(function* () {
        server.started += 1;
        yield* Effect.promise(() => server.answer);
        return {
          linked: true,
          cloudUserId: "account-1",
          relayUrl: "https://relay.example.com",
          relayIssuer: "https://relay.example.com",
          managedTunnelActive: server.managedTunnelActive,
          publishAgentActivity: false,
        } satisfies EnvironmentCloudLinkStateResult;
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            server.interrupted += 1;
          }),
        ),
      ),
  };
});
vi.mock(import("~/cloud/publicConfig"), async (original) => ({
  ...(await original()),
  hasCloudPublicConfig: () => true,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentCanConfigureRelay: () => true,
}));
vi.mock(import("~/cloud/cloudAuth"), async (original) => ({
  ...(await original()),
  useCloudAuth: (() => ({
    provider: "clerk",
    isLoaded: true,
    isSignedIn: true,
    userId: "account-1",
    accountLabel: null,
    getToken: async () => null,
    signIn: () => {},
    signOut: async () => {},
    hasSession: true,
    loadFailed: false,
    openAccount: null,
  })) as never,
}));
vi.mock(import("../clerk/useT3ConnectAuthPrompt"), async (original) => ({
  ...(await original()),
  useT3ConnectAuthPrompt: (() => ({ openAuthPrompt: () => {} })) as never,
}));

/** Stands in for the onboarding dialog, which reads the same link state from app start. */
function OnboardingReader({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return useCloudLinkState(environmentId).data === null ? null : <p>Startup read done</p>;
}

function AccessRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return (
    <AppAtomRegistryProvider>
      <CloudLinkRow
        environmentId={environmentId}
        canReadRelay
        canManageRelay
        connectDeviceApproval={null}
      />
    </AppAtomRegistryProvider>
  );
}

describe("CloudLinkRow", () => {
  it("shows a tunnel that started after the app's first read", async () => {
    setup();
    const environmentId = EnvironmentId.make("tunnel-after-startup");
    await using onboarding = await render(
      <AppAtomRegistryProvider>
        <OnboardingReader environmentId={environmentId} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(onboarding.getByText("Startup read done")).toBeVisible();

    server.managedTunnelActive = true;
    await using screen = await render(<AccessRow environmentId={environmentId} />);

    await expect.element(screen.getByRole("switch", { name: "Enable T3 Connect" })).toBeChecked();
    expect(server.started).toBe(2);
  });

  it("leaves a first read that is still running to answer", async () => {
    setup();
    let answer = () => {};
    server.answer = new Promise((resolve) => {
      answer = resolve;
    });
    server.managedTunnelActive = true;
    await using screen = await render(
      <AccessRow environmentId={EnvironmentId.make("still-reading")} />,
    );
    const toggle = screen.getByRole("switch", { name: "Enable T3 Connect" });
    await expect.element(toggle).toBeDisabled();

    answer();
    await expect.element(toggle).toBeChecked();
    expect(server).toMatchObject({ started: 1, interrupted: 0 });
  });
});
