// The checkbox uses CSS for its clickable dimensions.
import "~/index.css";
import { Atom, AsyncResult } from "effect/reactivity";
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
    data: [],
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

import { EnvironmentId } from "@t3tools/contracts";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

function Owner({ prefill = null }: { readonly prefill?: AddEnvironmentPrefill | null }) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.connectSshEnvironment.mockClear();
  mocks.connectPairing.mockClear();
  return stubGlobal("desktopBridge", {});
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

  it("confirms typed and pasted abbreviated addresses before pairing", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);
    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    const submit = page.getByRole("dialog").getByRole("button", { name: "Add environment" });
    const host = page.getByPlaceholder("backend.example.com");
    await userEvent.fill(host, "192.168.1:3773");
    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "EXAMPLE");
    await expect.element(submit).toBeDisabled();
    await userEvent.click(page.getByRole("checkbox", { name: /192\.168\.0\.1/ }));
    await expect.element(submit).toBeEnabled();
    await userEvent.fill(host, "0.0.0");
    await expect.element(submit).toBeDisabled();
    await userEvent.fill(host, "192.168.1.10");
    await expect.element(submit).toBeEnabled();
    await userEvent.fill(host, "http://192.168.1:3773/#token=PASTED");
    await expect.element(host).toHaveValue("http://192.168.1:3773");
    await expect.element(submit).toBeDisabled();
    const confirm = page.getByRole("checkbox", { name: /192\.168\.0\.1/ });
    await userEvent.click(confirm);
    await userEvent.click(sshCard());
    await userEvent.click(remoteCard());
    await expect.element(submit).toBeDisabled();
    await userEvent.click(confirm);
    await userEvent.click(submit);
    expect(mocks.connectPairing).toHaveBeenCalledWith({
      host: "http://192.168.1:3773",
      pairingCode: "PASTED",
    });
  });

  it("guards SSH Enter and preserves the confirmed target", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);
    await openDialogOnSsh();
    const submit = page.getByRole("dialog").getByRole("button", { name: "Add environment" });
    const ssh = page.getByPlaceholder("Search hosts or type devbox");
    await userEvent.fill(ssh, "user@0.0.0:2222");
    await userEvent.keyboard("{Enter}");
    expect(mocks.connectSshEnvironment).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("checkbox", { name: /0\.0\.0\.0/ }));
    await userEvent.click(submit);
    expect(mocks.connectSshEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({
        target: expect.objectContaining({ hostname: "0.0.0", username: "user", port: 2222 }),
      }),
    );
  });
});
