import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { makeThreadFixture } from "../../test-fixtures";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { SessionContextMeter } from "./SessionContextMeter";

const mocks = vi.hoisted(() => ({ providersValueAtom: vi.fn() }));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: mocks.providersValueAtom,
    },
  };
});
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock("../../state/use-orchestration-command", { spy: true });

function setup(provider: ServerProvider) {
  const providers = Atom.make<ReadonlyArray<ServerProvider>>([provider]);
  mocks.providersValueAtom.mockReturnValue(providers);
  const send = vi.fn().mockResolvedValue(undefined);
  vi.mocked(useOrchestrationCommand).mockReturnValue(send);
  return { providers, send };
}

it("enables sidebar compaction when the Antigravity workspace advertises it", async () => {
  const cwd = "/workspace/project";
  const checkedAt = "2026-11-27T12:00:00.000Z";
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    version: null,
    checkedAt,
    models: [],
    skills: [],
    slashCommands: [],
  };
  const { providers, send } = setup(provider);
  const modelSelection = { instanceId: provider.instanceId, model: "gemini-4-neon" };
  const thread = makeThreadFixture({ modelSelection });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SessionContextMeter
        thread={thread}
        driverKind={provider.driver}
        modelLabel="Gemini 4 Neon"
        cwd={cwd}
      />
    </AppAtomRegistryProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "Context usage unavailable" }));
  const compact = page.getByRole("button", { name: "Compact", exact: true });
  await expect.element(compact).toBeDisabled();

  await act(() =>
    appAtomRegistry.set(providers, [
      {
        ...provider,
        workspaceSnapshots: [
          { cwd, checkedAt, slashCommands: [{ name: "compact", description: "" }], skills: [] },
        ],
      },
    ]),
  );
  await expect.element(compact).toBeEnabled();
  await userEvent.click(compact);
  expect(send).toHaveBeenCalledExactlyOnceWith({
    environmentId: thread.environmentId,
    input: expect.objectContaining({
      threadId: thread.id,
      modelSelection,
      message: expect.objectContaining({ text: "/compact" }),
      dispatchMode: "queue",
    }),
  });
});
