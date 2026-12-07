import { type BootServiceStatus, EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as EffectModule from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { Atom } from "effect/reactivity";

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { act, fakeTimers, render } from "../../../../test/render";
import { FleetDetails } from "../EnvironmentsMapDetails";
import { buildFleetGraph } from "../environmentsMap.logic";
import { BootServiceRow } from "./BootServiceRow";

const server = vi.hoisted(() => ({
  phaseAtom: null as unknown,
  capable: true,
  status: null as unknown,
  readFails: false,
  answer: Promise.resolve(),
  reads: 0,
  sent: [] as unknown[],
  commandFailure: null as {
    readonly _tag: string;
    readonly message: string;
    readonly reason?: string;
  } | null,
  commandReply: null as unknown,
  dropsOnSend: false,
  shells: [] as unknown[],
  toast: vi.fn(),
  canManage: true,
}));

function setPhase(phase: string) {
  appAtomRegistry.set(server.phaseAtom as Atom.Writable<string>, phase);
}

function setup(status: BootServiceStatus | null) {
  setPhase("connected");
  server.capable = true;
  server.status = status;
  server.readFails = false;
  server.answer = Promise.resolve();
  server.reads = 0;
  server.sent = [];
  server.commandFailure = null;
  server.commandReply = null;
  server.dropsOnSend = false;
  server.shells = [];
  server.toast.mockReset();
  server.canManage = true;
}

vi.mock(import("~/connection/runtime"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const Layer = await import("effect/Layer");
  return { ...(await original()), connectionAtomRuntime: Atom.runtime(Layer.empty) as never };
});
vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => {
  const actual = await original();
  const Effect = await import("effect/Effect");
  const { Atom } = await import("effect/reactivity");
  const read = Effect.gen(function* () {
    server.reads += 1;
    yield* Effect.promise(() => server.answer);
    if (server.readFails) {
      return yield* Effect.fail({ _tag: "ReadFailed", message: "The read failed." } as const);
    }
    return server.status as BootServiceStatus;
  });
  const statusAtoms = Atom.family((_environmentId: string) =>
    Atom.make((get) =>
      get(server.phaseAtom as Atom.Atom<string>) === "connected" ? read : Effect.never,
    ),
  );
  return {
    ...actual,
    createEnvironmentRpcQueryAtomFamily: ((runtime: never, options: { tag: string }) =>
      options.tag === "bootService.getStatus"
        ? (target: { environmentId: string }) => statusAtoms(target.environmentId)
        : actual.createEnvironmentRpcQueryAtomFamily(runtime, options as never)) as never,
    createEnvironmentRpcCommand: ((
      runtime: never,
      options: {
        tag: string;
        label: string;
        onSuccess?: (
          target: unknown,
          registry: unknown,
          result: unknown,
        ) => EffectModule.Effect<void>;
      },
    ) =>
      options.tag === "bootService.setEnabled"
        ? {
            label: options.label,
            requiredScopes: [],
            permissionAtom: () => Atom.make(server.canManage),
            run: (
              registry: unknown,
              target: { environmentId: string; input: { enabled: boolean } },
            ) =>
              Effect.gen(function* () {
                server.sent.push(target.input);
                if (server.dropsOnSend) setPhase("reconnecting");
                if (server.commandFailure !== null) {
                  return yield* Effect.fail(server.commandFailure);
                }
                server.status = server.commandReply;
                yield* options.onSuccess?.(target, registry, server.commandReply) ?? Effect.void;
                return server.commandReply;
              }),
          }
        : actual.createEnvironmentRpcCommand(runtime, options as never)) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { useAtomValue } = await import("@effect/atom-react");
  const phaseAtom = Atom.make("connected").pipe(Atom.keepAlive);
  server.phaseAtom = phaseAtom;
  return {
    ...(await original()),
    useEnvironment: ((environmentId: EnvironmentId) => ({
      environmentId,
      label: "devbox",
      connection: { phase: useAtomValue(phaseAtom) },
      serverConfig: {
        environment: {
          platform: { os: "linux" },
          capabilities: server.capable ? { bootServiceControl: true } : {},
        },
      },
    })) as never,
  };
});
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  readThreadShells: (() => server.shells) as never,
}));
vi.mock(import("../../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: server.toast } };
});

function Row({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return (
    <AppAtomRegistryProvider>
      <BootServiceRow environmentId={environmentId} machineLabel="devbox" />
    </AppAtomRegistryProvider>
  );
}

const shell = (environmentId: EnvironmentId, title: string, status: string) => ({
  environmentId,
  title,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  interactionMode: "default",
  hasActionableProposedPlan: false,
  latestRun: null,
  runtime: { status, activeRunId: null },
});

const TITLE = "Start RuCode when devbox boots";
const NOT_INSTALLED = { _tag: "off", startsAt: "boot", turnOnRestartsServer: true } as const;

describe("BootServiceRow", () => {
  it("appears in the details of the machine selected on the Environments map", async () => {
    setup(NOT_INSTALLED);
    const environmentId = EnvironmentId.make("boot-map");
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [
        {
          environmentId,
          label: "devbox",
          machine: "server",
          phase: "connected",
          enabled: true,
          routes: [],
          activeRouteId: null,
          refusedRouteIds: [],
          offersLinks: true,
          canWriteAccess: true,
          hasLinkAddress: true,
          outgoing: { state: "loaded", links: [] },
        },
      ],
      connectMachines: [],
      now: DateTime.makeUnsafe("2026-11-19T12:00:00.000Z"),
    });
    const node = graph.nodes.find((entry) => entry.kind === "environment")!;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FleetDetails
          graph={graph}
          stacks={[]}
          environments={[]}
          connectProblem={null}
          selection={{ kind: "node", id: node.id }}
          found={null}
          onSelect={() => {}}
          onLinkFrom={() => {}}
          onLinkBack={() => {}}
          onToggleStack={() => {}}
          renderSavedEnvironment={() => null}
          renderConnectMachine={() => null}
          onAddEnvironment={() => {}}
        />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByRole("switch", { name: TITLE })).not.toBeChecked();
    await expect
      .element(screen.getByText("Not installed · agents here stop if devbox restarts"))
      .toBeVisible();
  });

  it("confirms a restart naming the working agents, and sends nothing on cancel", async () => {
    setup(NOT_INSTALLED);
    const environmentId = EnvironmentId.make("boot-off");
    server.shells = [
      shell(environmentId, "Fix login bug", "running"),
      shell(environmentId, "Write docs", "running"),
      shell(environmentId, "Old idea", "stopped"),
      shell(EnvironmentId.make("elsewhere"), "Other machine", "running"),
    ];
    server.commandReply = { _tag: "installing", startsAt: "boot" };
    await using screen = await render(<Row environmentId={environmentId} />);
    const toggle = screen.getByRole("switch", { name: TITLE });
    await expect
      .element(screen.getByText("Not installed · agents here stop if devbox restarts"))
      .toBeVisible();
    await expect.element(toggle).not.toBeChecked();

    await userEvent.click(toggle);
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog.getByText("Start RuCode when devbox boots?")).toBeVisible();
    await expect
      .element(
        dialog.getByText(
          "The 2 agents running there (Fix login bug, Write docs) restart with it and carry on from their last step.",
          { exact: false },
        ),
      )
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await expect.element(dialog).not.toBeInTheDocument();
    expect(server.sent).toEqual([]);
    await expect.element(toggle).not.toBeChecked();

    await userEvent.click(toggle);
    await userEvent.click(page.getByRole("button", { name: "Restart and turn on" }));
    await expect.element(screen.getByText("Installing the service…")).toBeVisible();
    expect(server.sent).toEqual([{ enabled: true }]);
    await expect.element(toggle).toBeChecked();
    await expect.element(toggle).toBeDisabled();
  });

  it("leaves the agents sentence out when none is working", async () => {
    setup(NOT_INSTALLED);
    const environmentId = EnvironmentId.make("boot-off-idle");
    server.shells = [shell(environmentId, "Old idea", "stopped")];
    await using screen = await render(<Row environmentId={environmentId} />);
    await userEvent.click(screen.getByRole("switch", { name: TITLE }));
    const dialog = page.getByRole("alertdialog");
    await expect
      .element(
        dialog.getByText(
          "RuCode installs a background service on devbox and restarts its server under that service. Your threads and history are unaffected, and this app reconnects on its own.",
        ),
      )
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  });

  it("names the one working agent in the singular", async () => {
    setup(NOT_INSTALLED);
    const environmentId = EnvironmentId.make("boot-off-one");
    server.shells = [shell(environmentId, "Fix login bug", "running")];
    await using screen = await render(<Row environmentId={environmentId} />);
    await userEvent.click(screen.getByRole("switch", { name: TITLE }));
    const dialog = page.getByRole("alertdialog");
    await expect
      .element(
        dialog.getByText(
          "The agent running there (Fix login bug) restarts with it and carries on from its last step.",
          { exact: false },
        ),
      )
      .toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  });

  it("drops the pending confirm when the machine disconnects", async () => {
    setup(NOT_INSTALLED);
    const environmentId = EnvironmentId.make("boot-confirm-dropped");
    server.shells = [shell(environmentId, "Fix login bug", "running")];
    await using screen = await render(<Row environmentId={environmentId} />);
    await userEvent.click(screen.getByRole("switch", { name: TITLE }));
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toBeVisible();

    setPhase("reconnecting");
    await expect.element(dialog).not.toBeInTheDocument();

    setPhase("connected");
    const toggle = screen.getByRole("switch", { name: TITLE });
    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).not.toBeChecked();
    expect(dialog.query()).toBeNull();
    expect(server.sent).toEqual([]);
  });

  it("turns off without a confirm and shows the off state the server returns", async () => {
    setup({ _tag: "on", startsAt: "boot", version: "1.0.0" });
    server.commandReply = { _tag: "off", startsAt: "boot", turnOnRestartsServer: false };
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-on")} />);
    const toggle = screen.getByRole("switch", { name: TITLE });
    await expect.element(screen.getByText("Starts at boot · service running")).toBeVisible();
    await expect.element(toggle).toBeChecked();
    await expect.element(toggle).toBeEnabled();

    await userEvent.click(toggle);
    await expect
      .element(screen.getByText("Doesn't start at boot · service running until it stops"))
      .toBeVisible();
    expect(server.sent).toEqual([{ enabled: false }]);
    await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
    await expect.element(toggle).not.toBeChecked();
  });

  it("holds the switch on and disabled while installing", async () => {
    setup({ _tag: "installing", startsAt: "boot" });
    await using screen = await render(
      <Row environmentId={EnvironmentId.make("boot-installing")} />,
    );
    const toggle = screen.getByRole("switch", { name: TITLE });
    await expect.element(screen.getByText("Installing the service…")).toBeVisible();
    await expect.element(toggle).toBeChecked();
    await expect.element(toggle).toBeDisabled();
  });

  it("rereads every two seconds while installing, and stops once it settles", async () => {
    setup({ _tag: "installing", startsAt: "boot" });
    let answer = () => {};
    server.answer = new Promise((resolve) => {
      answer = resolve;
    });
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-polling")} />);
    using _timers = fakeTimers();
    answer();
    await act(() => vi.advanceTimersByTimeAsync(0));
    await expect.element(screen.getByText("Installing the service…")).toBeVisible();
    expect(server.reads).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(1_900));
    expect(server.reads).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(server.reads).toBe(2);

    server.status = { _tag: "on", startsAt: "boot", version: "1.0.0" };
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await expect.element(screen.getByText("Starts at boot · service running")).toBeVisible();
    const settled = server.reads;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(server.reads).toBe(settled);
  });

  const FAILED = {
    _tag: "failed",
    startsAt: "boot",
    reason: "command-failed",
    detail: null,
    turnOnRestartsServer: true,
  } as const;
  const ON = { _tag: "on", startsAt: "boot", version: "1.0.0" } as const;
  const NEEDS_LINGERING = {
    _tag: "needs-lingering",
    startsAt: "boot",
    lingerCommand: "sudo loginctl enable-linger dev",
  } as const;
  const SHOWN = {
    on: "Starts at boot · service running",
    failed: "Couldn't install the service: A service manager command failed.",
    "needs-lingering": "Service running · stops when you sign out of devbox",
    off: "Doesn't start at boot · service running until it stops",
  };

  it.each([ON, FAILED, NEEDS_LINGERING])(
    "settles an install to $_tag once the machine reconnects and answers",
    async (answered) => {
      setup({ _tag: "installing", startsAt: "boot" });
      await using screen = await render(
        <Row environmentId={EnvironmentId.make(`boot-install-${answered._tag}`)} />,
      );
      await expect.element(screen.getByText("Installing the service…")).toBeVisible();

      setPhase("reconnecting");
      await expect.element(screen.getByText("Installing the service…")).not.toBeInTheDocument();
      server.status = answered;
      setPhase("connected");
      await expect.element(screen.getByText(SHOWN[answered._tag], { exact: false })).toBeVisible();
    },
  );

  it("turns on again from a failed install", async () => {
    setup(FAILED);
    server.commandReply = { _tag: "installing", startsAt: "boot" };
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-retry")} />);
    await userEvent.click(screen.getByRole("switch", { name: TITLE }));
    await userEvent.click(page.getByRole("button", { name: "Restart and turn on" }));
    await expect.element(screen.getByText("Installing the service…")).toBeVisible();
    expect(server.sent).toEqual([{ enabled: true }]);
  });

  it("shows a failed install with How to fix and the switch available again", async () => {
    setup({
      _tag: "failed",
      startsAt: "boot",
      reason: "user-manager-unavailable",
      detail: "systemctl --user: Failed to connect to bus",
      turnOnRestartsServer: true,
    });
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-failed")} />);
    await expect
      .element(
        screen.getByText(
          "Couldn't install the service: devbox has no systemd user manager for your account.",
        ),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "How to fix" }))
      .toHaveAttribute(
        "href",
        "https://github.com/mayberuk/rucode/blob/main/docs/user/background-service.md",
      );
    const toggle = screen.getByRole("switch", { name: TITLE });
    await expect.element(toggle).not.toBeChecked();
    await expect.element(toggle).toBeEnabled();

    await userEvent.hover(screen.getByText("has no systemd user manager", { exact: false }));
    await expect
      .element(page.getByText("systemctl --user: Failed to connect to bus"))
      .toBeVisible();
  });

  it("copies the linger command when the service stops at sign-out", async () => {
    setup({
      _tag: "needs-lingering",
      startsAt: "boot",
      lingerCommand: "sudo loginctl enable-linger dev",
    });
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-linger")} />);
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await expect
      .element(screen.getByText("Service running · stops when you sign out of devbox"))
      .toBeVisible();
    await expect.element(screen.getByRole("switch", { name: TITLE })).toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(write).toHaveBeenCalledWith("sudo loginctl enable-linger dev");
    await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
  });

  it("disables the switch with the reason on a server the desktop app runs", async () => {
    setup({ _tag: "unavailable", reason: "desktop-app-hosted" });
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-desktop")} />);
    await expect
      .element(
        screen.getByText(
          "The RuCode app on this computer runs RuCode here, so it can't also run as a background service.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("switch", { name: TITLE })).toBeDisabled();
  });

  it("asks for a newer server and never reads the status", async () => {
    setup(NOT_INSTALLED);
    server.capable = false;
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-old")} />);
    await expect.element(screen.getByText("Needs a newer RuCode on devbox")).toBeVisible();
    expect(screen.container.querySelector("[role=switch]")).toBeNull();
    expect(server.reads).toBe(0);
    expect(server.sent).toEqual([]);
  });

  it("shows the title and description with no switch until the first answer", async () => {
    setup(NOT_INSTALLED);
    let answer = () => {};
    server.answer = new Promise((resolve) => {
      answer = resolve;
    });
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-loading")} />);
    await expect.element(screen.getByText(TITLE)).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Installs RuCode on devbox as a background service, so agents there keep working after a reboot and with no app connected.",
        ),
      )
      .toBeVisible();
    expect(screen.container.querySelector("[role=switch]")).toBeNull();

    answer();
    await expect.element(screen.getByRole("switch", { name: TITLE })).not.toBeChecked();
  });

  it("offers Retry when the read fails, and shows the answer after a retry", async () => {
    setup({ _tag: "on", startsAt: "boot", version: "1.0.0" });
    server.readFails = true;
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-error")} />);
    await expect.element(screen.getByText("Couldn't check the service")).toBeVisible();

    server.readFails = false;
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await expect.element(screen.getByText("Starts at boot · service running")).toBeVisible();
    expect(server.reads).toBe(2);
  });

  it("hides the row while disconnected and shows the answer once connected", async () => {
    setup({ _tag: "on", startsAt: "boot", version: "1.0.0" });
    setPhase("reconnecting");
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-offline")} />);
    expect(screen.container.textContent).toBe("");
    expect(server.reads).toBe(0);

    setPhase("connected");
    await expect.element(screen.getByText("Starts at boot · service running")).toBeVisible();
  });

  it.each([ON, FAILED, NEEDS_LINGERING, { ...NOT_INSTALLED, turnOnRestartsServer: false }])(
    "shows $_tag, not an error, after a reply lost with the connection",
    async (answered) => {
      setup({ _tag: "off", startsAt: "boot", turnOnRestartsServer: false });
      server.commandFailure = { _tag: "RpcClientError", message: "SocketCloseError: 1006" };
      server.dropsOnSend = true;
      await using screen = await render(
        <Row environmentId={EnvironmentId.make(`boot-dropped-${answered._tag}`)} />,
      );
      const toggle = screen.getByRole("switch", { name: TITLE });
      await userEvent.click(toggle);
      await expect.element(toggle).not.toBeInTheDocument();

      server.status = answered;
      setPhase("connected");
      await expect.element(screen.getByText(SHOWN[answered._tag], { exact: false })).toBeVisible();
      expect(server.sent).toEqual([{ enabled: true }]);
      expect(server.toast).not.toHaveBeenCalled();
    },
  );

  it("pads the row evenly when there is no linger command under it", async () => {
    setup(NOT_INSTALLED);
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-padding")} />);
    await expect.element(screen.getByRole("switch", { name: TITLE })).toBeVisible();
    const style = getComputedStyle(screen.container.querySelector("[data-slot=settings-row]")!);
    expect(style.paddingBottom).toBe(style.paddingTop);
  });

  it("gives the keyboard the reason a connection can't manage the service", async () => {
    setup(ON);
    server.canManage = false;
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-readonly")} />);
    const toggle = screen.getByRole("switch", { name: TITLE });
    await expect.element(toggle).toBeDisabled();

    await userEvent.tab();
    expect(document.activeElement).toBe(toggle.element().parentElement);
    await expect
      .element(page.getByText("This connection can't manage RuCode on devbox."))
      .toBeVisible();
  });

  it("announces a status change in the same live region", async () => {
    setup(ON);
    server.commandReply = { _tag: "off", startsAt: "boot", turnOnRestartsServer: false };
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-announce")} />);
    const status = screen.getByRole("status");
    await expect.element(status).toHaveTextContent(SHOWN.on);
    const region = status.element();

    await userEvent.click(screen.getByRole("switch", { name: TITLE }));
    await expect.element(status).toHaveTextContent(SHOWN.off);
    expect(status.element()).toBe(region);
  });

  it("reports a refused command and leaves the switch where it was", async () => {
    setup({ _tag: "off", startsAt: "boot", turnOnRestartsServer: false });
    server.commandFailure = {
      _tag: "BootServiceControlError",
      reason: "busy",
      message: "A turn-on is already running.",
    };
    await using screen = await render(<Row environmentId={EnvironmentId.make("boot-busy")} />);
    const toggle = screen.getByRole("switch", { name: TITLE });
    await expect.element(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await vi.waitFor(() =>
      expect(server.toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't turn on the service on devbox" }),
      ),
    );
    await expect.element(toggle).not.toBeChecked();
    await expect.element(toggle).toBeEnabled();
  });
});
