import { RegistryProvider } from "@effect/atom-react";
import { DEFAULT_HOME_ID, EnvironmentId, type Home, HomeId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { initializeI18n } from "~/i18n/initializeI18n";

const environmentId = EnvironmentId.make("hub");
const model = { instanceId: "codex", model: "gpt-5" };

const state = vi.hoisted(() => ({
  homes: [] as Array<Home>,
  providers: true,
  create: vi.fn(),
  remove: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock(import("../../state/home"), async () => {
  const { Atom } = await import("effect/reactivity");
  const hub = (await import("@t3tools/contracts")).EnvironmentId.make("hub");
  return {
    homeEnvironment: { create: "create", remove: "remove" } as never,
    homeEnvironmentIdAtom: Atom.make(hub),
    homeFolderByIdAtom: Atom.make({ home: "/home" }) as never,
    homesAtom: Atom.make(() => state.homes),
  } as never;
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: "create" | "remove") => state[command]) as never,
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

const home = (id: string, name: string, threadId: string | null): Home => ({
  id: HomeId.make(id),
  name,
  threadId: threadId === null ? null : ThreadId.make(threadId),
  watchAll: false,
  watches: [],
});

function setup(homes: Array<Home>) {
  initializeI18n(() => {});
  state.homes = homes;
  state.providers = true;
  state.create.mockReset().mockResolvedValue({
    _tag: "Success",
    value: { homeId: "automations", threadId: "home:automations" },
  });
  state.remove.mockReset().mockResolvedValue({ _tag: "Success", value: undefined });
  state.navigate.mockReset();
}

it("creates a group from its name and what it owns, on the chosen model", async () => {
  setup([home(DEFAULT_HOME_ID, "Home", null)]);
  await using screen = await render(
    <RegistryProvider>
      <HomeSettings />
    </RegistryProvider>,
  );

  await userEvent.type(screen.getByLabelText("Name"), "  Automations ");
  await userEvent.type(screen.getByLabelText("What does it own?"), "Scheduled tasks");
  await screen.getByRole("button", { name: "Create group" }).click();

  expect(state.create).toHaveBeenCalledWith({
    environmentId,
    input: { name: "Automations", instructions: "Scheduled tasks", modelSelection: model },
  });
  await vi.waitFor(() =>
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/$environmentId/$threadId" }),
    ),
  );
});

it("does not create a group without a name", async () => {
  setup([home(DEFAULT_HOME_ID, "Home", null)]);
  await using screen = await render(
    <RegistryProvider>
      <HomeSettings />
    </RegistryProvider>,
  );

  await expect.element(screen.getByRole("button", { name: "Create group" })).toBeDisabled();
  expect(state.create).not.toHaveBeenCalled();
});

it("removes a group but offers no removal for the default Home", async () => {
  setup([home(DEFAULT_HOME_ID, "Home", null), home("automations", "Automations", null)]);
  await using screen = await render(
    <RegistryProvider>
      <HomeSettings />
    </RegistryProvider>,
  );

  await screen.getByRole("button", { name: "Remove" }).click();

  expect(state.remove).toHaveBeenCalledWith({
    environmentId,
    input: { homeId: "automations" },
  });
  expect(screen.getByRole("button", { name: "Remove" }).elements()).toHaveLength(1);
});

it("offers a group that is off its removal even with no provider to turn it on", async () => {
  setup([home(DEFAULT_HOME_ID, "Home", null), home("automations", "Automations", null)]);
  state.providers = false;
  await using screen = await render(
    <RegistryProvider>
      <HomeSettings />
    </RegistryProvider>,
  );

  await expect.element(screen.getByText("No providers available.").first()).toBeVisible();
  await screen.getByRole("button", { name: "Remove" }).click();
  expect(state.remove).toHaveBeenCalledWith({
    environmentId,
    input: { homeId: "automations" },
  });
});

it("titles the default Home's first row like a group's, and says what turning a group off did", async () => {
  setup([
    home(DEFAULT_HOME_ID, "Home", "home:default"),
    home("automations", "Automations", "home:automations"),
    home("harness", "Harness", null),
  ]);
  await using screen = await render(
    <RegistryProvider>
      <HomeSettings />
    </RegistryProvider>,
  );

  await expect.element(screen.getByText("Coordinator chat").first()).toBeVisible();
  expect(screen.getByText("Coordinator chat").elements()).toHaveLength(2);
  await expect
    .element(
      screen.getByText("Turning it off lets go of the chats you added to it.", { exact: false }),
    )
    .toBeVisible();
});
