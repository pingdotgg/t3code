import { type BootServiceStatus, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import type { EnvironmentPresentation } from "~/state/environments";
import { render } from "../../../../test/render";
import { ToastProvider } from "../../ui/toast";
import { BootServiceOfferCoordinator } from "./BootServiceOfferCoordinator";

type Fixture = Pick<EnvironmentPresentation, "environmentId" | "label"> & {
  phase: EnvironmentPresentation["connection"]["phase"];
  supported: boolean;
  status: BootServiceStatus;
  canManage: boolean;
};

const server = vi.hoisted(() => ({
  machines: [] as Fixture[],
  read: vi.fn<(environmentId: EnvironmentId) => BootServiceStatus>(),
  write:
    vi.fn<
      (target: { environmentId: EnvironmentId; input: { enabled: boolean } }) => BootServiceStatus
    >(),
}));

vi.mock(import("~/state/environments"), async (original) => {
  const actual = await original();
  const environments = () =>
    server.machines.map((machine) => ({
      ...machine,
      connection: { phase: machine.phase },
      serverConfig: {
        environment: {
          capabilities: machine.supported ? { bootServiceControl: true } : {},
          platform: { os: "linux" },
        },
      },
    }));
  return {
    ...actual,
    useEnvironments: () => ({
      isReady: true,
      networkStatus: "online",
      environments: environments() as unknown as EnvironmentPresentation[],
      presentationById: new Map(),
    }),
    useEnvironment: (environmentId) =>
      (environments().find((entry) => entry.environmentId === environmentId) ??
        null) as EnvironmentPresentation | null,
  };
});

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  const Effect = await import("effect/Effect");
  const { Atom } = await import("effect/reactivity");
  const status = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(Effect.sync(() => server.read(environmentId))),
  );
  const send = {
    label: "set boot service enabled",
    requiredScopes: [],
    permissionAtom: (environmentId: EnvironmentId) =>
      Atom.make(
        server.machines.find((entry) => entry.environmentId === environmentId)?.canManage === true,
      ),
    run: (_registry: unknown, target: Parameters<typeof server.write>[0]) =>
      Effect.sync(() => server.write(target)),
  };
  return {
    ...actual,
    createEnvironmentRpcQueryAtomFamily: ((runtime: never, options: { tag: string }) =>
      options.tag === WS_METHODS.bootServiceGetStatus
        ? (target: { environmentId: EnvironmentId }) => status(target.environmentId)
        : actual.createEnvironmentRpcQueryAtomFamily(runtime, options as never)) as never,
    createEnvironmentRpcCommand: ((runtime: never, options: { tag: string }) =>
      options.tag === WS_METHODS.bootServiceSetEnabled
        ? send
        : actual.createEnvironmentRpcCommand(runtime, options as never)) as never,
  };
});

const OFF = { _tag: "off", startsAt: "boot", turnOnRestartsServer: true } as const;
const TITLE = "Desk doesn't start RuCode at boot";
const offer = () => page.getByText(TITLE, { exact: true });

function machine(id: string, label = "Desk", overrides: Partial<Fixture> = {}): Fixture {
  return {
    environmentId: EnvironmentId.make(id),
    label,
    phase: "connected",
    supported: true,
    status: OFF,
    canManage: true,
    ...overrides,
  };
}

async function setup(...machines: Fixture[]) {
  await page.viewport(1280, 800);
  server.machines = machines;
  server.read.mockReset().mockImplementation((id) => {
    const machine = server.machines.find((entry) => entry.environmentId === id);
    if (!machine) throw new Error(`Unexpected status request for ${id}`);
    return machine.status;
  });
  server.write.mockReset().mockReturnValue({ _tag: "installing", startsAt: "boot" });
}

function app(mounted = true) {
  return (
    <AppAtomRegistryProvider>
      <ToastProvider>{mounted ? <BootServiceOfferCoordinator /> : null}</ToastProvider>
    </AppAtomRegistryProvider>
  );
}

describe("BootServiceOfferCoordinator", () => {
  it("shows one offer with both actions after connecting and keeps one on rerender", async () => {
    const desk = machine("initial-connection", "Desk", { phase: "reconnecting" });
    await setup(desk);
    await using screen = await render(app());
    await expect.element(offer()).not.toBeInTheDocument();
    expect(server.read).not.toHaveBeenCalled();

    desk.phase = "connected";
    await screen.rerender(app());
    await expect.element(offer()).toBeVisible();
    await expect.element(page.getByText("Agents there stop if it restarts.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Turn on…" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Not now" })).toBeVisible();
    await screen.rerender(app());
    expect(offer().elements()).toHaveLength(1);
  });

  it("withdraws the offer on disconnect and restores it on reconnect", async () => {
    const desk = machine("reconnect");
    await setup(desk);
    await using screen = await render(app());
    await expect.element(offer()).toBeVisible();

    desk.phase = "reconnecting";
    await screen.rerender(app());
    await expect.element(offer()).not.toBeInTheDocument();

    desk.phase = "connected";
    await screen.rerender(app());
    await expect.element(offer()).toBeVisible();
    expect(offer().elements()).toHaveLength(1);
  });

  it("opens the Settings confirmation and enables only after it is accepted", async () => {
    const desk = machine("confirm-turn-on");
    await setup(desk);
    await using screen = await render(app());
    const turnOn = page.getByRole("button", { name: "Turn on…" });
    const confirm = page.getByRole("alertdialog", { name: "Start RuCode when Desk boots?" });
    await turnOn.click();
    await expect.element(confirm).toBeVisible();
    expect(server.write).not.toHaveBeenCalled();

    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect.element(confirm).not.toBeInTheDocument();
    expect(server.write).not.toHaveBeenCalled();

    await turnOn.click();
    await confirm.getByRole("button", { name: "Restart and turn on" }).click();
    await expect.element(offer()).not.toBeInTheDocument();
    expect(server.write.mock.calls).toEqual([
      [{ environmentId: desk.environmentId, input: { enabled: true } }],
    ]);

    await screen.rerender(app(false));
    await screen.rerender(app());
    await expect.element(offer()).not.toBeInTheDocument();
  });

  it("uses login wording and enables without a confirm when no restart is required", async () => {
    const mac = machine("mac", "Studio", {
      status: { _tag: "off", startsAt: "login", turnOnRestartsServer: false },
    });
    await setup(mac);
    server.write.mockReturnValue({ _tag: "on", startsAt: "login", version: "1.2.3" });
    await using _screen = await render(app());
    const loginTitle = page.getByText("Studio doesn't start RuCode when you log in");
    await expect.element(loginTitle).toBeVisible();
    await page.getByRole("button", { name: "Turn on…" }).click();
    await expect.element(loginTitle).not.toBeInTheDocument();
    expect(server.write.mock.calls).toEqual([
      [{ environmentId: mac.environmentId, input: { enabled: true } }],
    ]);
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
  });

  it.each([
    { id: "not-now", button: "Not now" },
    { id: "close", button: "Dismiss notification" },
  ])("persists a dismissal via $button per machine", async ({ id, button }) => {
    const desk = machine(id);
    await setup(desk);
    await using screen = await render(app());
    await page.getByRole("button", { name: button }).click();
    await expect.element(offer()).not.toBeInTheDocument();

    await screen.rerender(app(false));
    await setup(desk, machine("lab", "Lab"));
    await screen.rerender(app());
    await expect.element(page.getByText("Lab doesn't start RuCode at boot")).toBeVisible();
    await expect.element(offer()).not.toBeInTheDocument();
  });

  it("does not persist a dismissal when the enable reply reports a failure", async () => {
    await setup(
      machine("failed-turn-on", "Desk", { status: { ...OFF, turnOnRestartsServer: false } }),
    );
    server.write.mockReturnValue({
      _tag: "failed",
      startsAt: "boot",
      reason: "command-failed",
      detail: null,
      turnOnRestartsServer: false,
    });
    await using screen = await render(app());
    await page.getByRole("button", { name: "Turn on…" }).click();
    expect(server.write).toHaveBeenCalledTimes(1);
    await screen.rerender(app(false));
    await expect.element(offer()).not.toBeInTheDocument();
    await screen.rerender(app());
    await expect.element(offer()).toBeVisible();
  });

  it("offers only machines this connection may turn the service on for", async () => {
    const readOnly = machine("read-only", "Desk", { canManage: false });
    await setup(readOnly, machine("maintained", "Lab"));
    await using _screen = await render(app());
    await expect.element(page.getByText("Lab doesn't start RuCode at boot")).toBeVisible();
    await expect.element(offer()).not.toBeInTheDocument();
  });

  it("waits for a window with room for the map, without using up the offer", async () => {
    const desk = machine("narrow-window");
    await setup(desk);
    await page.viewport(390, 844);
    await using _screen = await render(app());
    await vi.waitFor(() => expect(server.read).toHaveBeenCalledWith(desk.environmentId));
    await expect.element(offer()).not.toBeInTheDocument();

    await page.viewport(1280, 800);
    await expect.element(offer()).toBeVisible();
    await page.viewport(390, 844);
    await expect.element(offer()).not.toBeInTheDocument();
    await page.viewport(1280, 800);
    await expect.element(offer()).toBeVisible();
  });

  it("goes to the machine's settings once the confirm is accepted, not before", async () => {
    const desk = machine("navigate-after-confirm");
    await setup(desk);
    await using screen = await render(app());
    const location = () => screen.router!.state.location;
    const turnOn = page.getByRole("button", { name: "Turn on…" });
    const confirm = page.getByRole("alertdialog", { name: "Start RuCode when Desk boots?" });

    await turnOn.click();
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect.element(confirm).not.toBeInTheDocument();
    expect(location().pathname).toBe("/");

    await turnOn.click();
    await expect.element(confirm).toBeVisible();
    expect(location().pathname).toBe("/");
    await confirm.getByRole("button", { name: "Restart and turn on" }).click();
    await expect.poll(() => location().pathname).toBe("/settings/connections");
    expect(location().search).toEqual({ machine: desk.environmentId });
  });

  it("goes to the machine's settings when turning on without a confirm fails", async () => {
    const desk = machine("navigate-failure", "Desk", {
      status: { ...OFF, turnOnRestartsServer: false },
    });
    await setup(desk);
    server.write.mockReturnValue({
      _tag: "failed",
      startsAt: "boot",
      reason: "command-failed",
      detail: null,
      turnOnRestartsServer: false,
    });
    await using screen = await render(app());
    await page.getByRole("button", { name: "Turn on…" }).click();
    await expect.poll(() => screen.router!.state.location.pathname).toBe("/settings/connections");
    expect(screen.router!.state.location.search).toEqual({ machine: desk.environmentId });
  });

  it("shows no offer for an enabled service", async () => {
    const desk = machine("already-on", "Desk", {
      status: { _tag: "on", startsAt: "boot", version: "1.2.3" },
    });
    await setup(desk);
    await using _screen = await render(app());
    expect(server.read).toHaveBeenCalledWith(desk.environmentId);
    await expect.element(offer()).not.toBeInTheDocument();
  });

  it("shows no offer and does not query a server without the capability", async () => {
    await setup(machine("without-capability", "Desk", { supported: false }));
    await using _screen = await render(app());
    expect(server.read).not.toHaveBeenCalled();
    await expect.element(offer()).not.toBeInTheDocument();
  });
});
