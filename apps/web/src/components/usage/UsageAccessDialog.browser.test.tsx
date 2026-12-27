import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  mutateProviderInstance: vi.fn(),
  config: null as unknown,
  environments: null as never as Atom.Writable<readonly unknown[]>,
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.config) as never,
      mutateProviderInstance: "mutateProviderInstance" as never,
    },
  };
});
vi.mock(import("../../state/usage"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useUsage: ((...input: Parameters<typeof actual.useUsage>) => ({
      ...actual.useUsage(...input),
      selectedEnvironments: useAtomValue(state.environments),
    })) as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: "mutateProviderInstance") => state[command]) as never,
}));

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsagePage } from "./UsagePage";

const environment = (isConnected: boolean) => ({
  environmentId: EnvironmentId.make("primary"),
  label: "cups",
  pinned: false,
  isPending: false,
  isConnected,
  canReadDiagnostics: true,
  accessRequests: isConnected
    ? ["claudeAgent", "codex"].map((driver) => ({
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
      }))
    : [],
  error: null,
  summary: null,
});

it("says what each agent's access reads and saves only the agents left on, also after a dropped connection", async () => {
  state.config = Atom.make({ settings: { providerInstances: {} } });
  state.mutateProviderInstance.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.environments = Atom.make<readonly unknown[]>([environment(true)]).pipe(Atom.keepAlive);
  await using _screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsagePage />
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByText("Session history and sign-in")).toBeVisible();
  await expect.element(page.getByText("Session history", { exact: true })).toBeVisible();

  await page.getByRole("switch", { name: /Codex/ }).click();
  appAtomRegistry.set(state.environments, [environment(false)]);
  await expect.element(page.getByRole("switch", { name: /Codex/ })).not.toBeInTheDocument();
  appAtomRegistry.set(state.environments, [environment(true)]);
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await vi.waitFor(() => expect(state.mutateProviderInstance).toHaveBeenCalledTimes(2));

  const saved = state.mutateProviderInstance.mock.calls.map(
    ([call]) => call.input.providerInstanceMutation.instance,
  );
  expect(saved).toEqual([
    { driver: "claudeAgent", usageAccess: "allowed" },
    { driver: "codex", usageAccess: "denied" },
  ]);
});
