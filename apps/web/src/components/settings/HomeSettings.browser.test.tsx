import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("hub");
const model = { instanceId: "codex", model: "gpt-5" };

const state = vi.hoisted(() => ({
  threadId: null as ThreadId | null,
  providers: true,
  enable: vi.fn(),
  startFresh: vi.fn(),
  disable: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock(import("../../state/home"), async () => {
  const { Atom } = await import("effect/reactivity");
  const hub = (await import("@t3tools/contracts")).EnvironmentId.make("hub");
  return {
    homeEnvironment: { enable: "enable", startFresh: "startFresh", disable: "disable" },
    homeEnvironmentIdAtom: Atom.make(hub),
    homeWorkspaceRootAtom: Atom.make("/home"),
    homeThreadIdAtom: Atom.make(() => state.threadId),
  } as never;
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: "enable" | "startFresh" | "disable") => state[command]) as never,
}));
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => ({ defaultModelSelection: model })) as never,
}));
vi.mock(import("../../providerInstances"), async (original) => ({
  ...(await original()),
  providerInstanceEntriesFor: (() =>
    state.providers ? [{ instanceId: "codex", enabled: true, isAvailable: true }] : []) as never,
}));
vi.mock(import("../chat/ProviderModelPicker"), () => ({
  ProviderModelPicker: (() => <span>model picker</span>) as never,
}));

import { HomeSettings } from "./HomeSettings";

function setup(threadId: ThreadId | null) {
  state.threadId = threadId;
  state.providers = true;
  state.enable
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { threadId: "home:first" } });
  state.startFresh
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { threadId: "home:next" } });
  state.disable.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.navigate.mockReset();
}

it("turns on Home with the selected model and opens its thread", async () => {
  setup(null);
  await using screen = await render(
    <RegistryProvider>
      <HomeSettings />
    </RegistryProvider>,
  );

  await screen.getByRole("button", { name: "Turn on Home" }).click();
  expect(state.enable).toHaveBeenCalledWith({ environmentId, input: { modelSelection: model } });
  await vi.waitFor(() =>
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: "home:first" },
    }),
  );
});

it("keeps Home off when no provider is available", async () => {
  setup(null);
  state.providers = false;
  await using screen = await render(
    <RegistryProvider>
      <HomeSettings />
    </RegistryProvider>,
  );

  await expect.element(screen.getByText("No providers available.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Turn on Home" }).elements()).toHaveLength(0);
});

it("opens the current Home and follows the new thread after a fresh start", async () => {
  const threadId = ThreadId.make("home:current");
  setup(threadId);
  await using screen = await render(
    <RegistryProvider>
      <HomeSettings />
    </RegistryProvider>,
  );

  await screen.getByRole("button", { name: "Open Home" }).click();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId, threadId },
  });
  await screen.getByRole("button", { name: "Start fresh" }).click();
  expect(state.startFresh).toHaveBeenCalledWith({ environmentId, input: {} });
  await vi.waitFor(() =>
    expect(state.navigate).toHaveBeenLastCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: "home:next" },
    }),
  );
});

it("turns off Home without opening another thread", async () => {
  setup(ThreadId.make("home:current"));
  await using screen = await render(
    <RegistryProvider>
      <HomeSettings />
    </RegistryProvider>,
  );

  await screen.getByRole("button", { name: "Turn off" }).click();
  expect(state.disable).toHaveBeenCalledWith({ environmentId, input: {} });
  expect(state.navigate).not.toHaveBeenCalled();
});
