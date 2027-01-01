import { SshConnectionProfile, SshConnectionTarget } from "@t3tools/client-runtime/connection";
import type { DesktopDiscoveredSshHost } from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";
import type { EnvironmentPresentation } from "~/state/environments";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  connectSshEnvironment: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(
    async () => AsyncResult.success(undefined),
  ),
  connectPairing: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  hosts: [] as DesktopDiscoveredSshHost[],
  refresh: () => {},
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectSshEnvironment: mocks.connectSshEnvironment as never,
  connectPairing: mocks.connectPairing as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: mocks.hosts,
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useRelayEnvironmentDiscovery: (() => ({ environments: new Map() })) as never,
}));
vi.mock(import("~/state/server"), async (original) => ({
  ...(await original()),
  primaryServerKeybindingsAtom: Atom.make([]) as never,
}));

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

function Owner({
  prefill = null,
  savedEnvironments = [],
}: {
  readonly prefill?: AddEnvironmentPrefill | null;
  readonly savedEnvironments?: ReadonlyArray<EnvironmentPresentation>;
}) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={null}
        error={error}
        savedEnvironments={savedEnvironments}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup(bridge = {}) {
  mocks.hosts = [];
  mocks.connectSshEnvironment.mockClear();
  mocks.connectPairing.mockClear();
  return stubGlobal("desktopBridge", bridge);
}

const remoteCard = () => page.getByRole("button", { name: /Remote link/ });
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

async function openDialogOnSsh() {
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await userEvent.click(sshCard());
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await expect.element(remoteCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByPlaceholder("backend.example.com")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("connects over SSH to a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );

    await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
      expectedEnvironmentId: vm,
    });
  });

  it.each([
    [2223, 2222, "ssh-config"],
    [2222, 2222, "ssh-config"],
    [2223, 2200, "ssh-config"],
    [2222, 22, "known-hosts"],
    [2223, 22, "known-hosts"],
  ] as const)(
    "keeps the other SSH suggestion after saving %i with OpenSSH resolving %i (%s)",
    async (port, resolvedPort, source) => {
      const host = { alias: "box", hostname: "box.example", username: "dev" };
      const resolveSshHost = vi.fn(async () => ({ ...host, port: resolvedPort }));
      using _bridge = setup({ resolveSshHost });
      mocks.hosts = [
        source === "ssh-config"
          ? { ...host, username: null, port: null, configuredPort: 2222, source }
          : { alias: "box", hostname: "box", username: null, port: 2222, source },
        { alias: "box", hostname: "box", username: null, port: 2223, source: "known-hosts" },
      ];
      const connection = {
        environmentId: EnvironmentId.make("box"),
        label: "box",
        connectionId: "ssh",
      };
      const saved: EnvironmentPresentation = {
        environmentId: connection.environmentId,
        label: connection.label,
        displayUrl: null,
        relayManaged: false,
        pinned: false,
        entry: {
          target: new SshConnectionTarget(connection),
          profile: Option.some(
            new SshConnectionProfile({
              ...connection,
              target: { ...host, port },
            }),
          ),
          alternateRoutes: [],
          enabled: true,
        },
        connection: { phase: "available", error: null, traceId: null },
        serverConfig: null,
        refusedRouteIds: [],
      };
      await using _screen = await render(<Owner savedEnvironments={[saved]} />);

      await openDialogOnSsh();
      await userEvent.click(page.getByPlaceholder("Search hosts or type devbox"));
      const first = source === "ssh-config" ? "box.example" : "box:2222";
      const sibling = page.getByText(port === 2223 ? first : "box:2223");
      expect(resolveSshHost).not.toHaveBeenCalled();
      await expect.element(sibling).toBeVisible();
      await expect
        .element(page.getByText(port === 2223 ? "box:2223" : first))
        .not.toBeInTheDocument();
      await userEvent.click(sibling);
      await vi.waitFor(() =>
        expect(mocks.connectSshEnvironment).toHaveBeenCalledWith({
          label: "",
          target: {
            ...host,
            port: port === 2222 ? 2223 : source === "ssh-config" ? resolvedPort : 2222,
          },
        }),
      );
    },
  );

  it("reopens on Remote link after adding an SSH environment", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("Search hosts or type devbox"), "devbox");
    await userEvent.click(
      page.getByRole("dialog").getByRole("button", { name: "Add environment" }),
    );
    expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce();

    await expectDefaultModeAfterReopen();
  });
});
