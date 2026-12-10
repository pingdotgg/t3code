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
  beginGatewaySignIn: vi.fn<(input: unknown) => Promise<AtomCommandResult<unknown, Error>>>(),
  completeGatewaySignIn: vi.fn<(input: unknown) => Promise<AtomCommandResult<unknown, Error>>>(),
  cancelGatewaySignIn: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(
    async () => AsyncResult.success(undefined),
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
  beginGatewaySignIn: mocks.beginGatewaySignIn as never,
  completeGatewaySignIn: mocks.completeGatewaySignIn as never,
  cancelGatewaySignIn: mocks.cancelGatewaySignIn as never,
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
import * as Option from "effect/Option";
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

function setup(bridge: object = {}) {
  mocks.connectSshEnvironment.mockClear();
  mocks.connectPairing.mockClear();
  mocks.beginGatewaySignIn.mockReset();
  mocks.completeGatewaySignIn.mockReset();
  mocks.completeGatewaySignIn.mockResolvedValue(
    AsyncResult.success(Option.some("environment-box")),
  );
  mocks.cancelGatewaySignIn.mockClear();
  return stubGlobal("desktopBridge", bridge);
}

/** A machine that answered through its company gateway, after the person signed in. */
const signedIn = (proxySignIn: "none" | "optional" | "required") => ({
  profileId: "profile-1",
  httpBaseUrl: "https://box.example.com/",
  signedIn: true,
  environmentId: EnvironmentId.make("box"),
  label: "Ada's dev box",
  proxySignIn,
});

const dialog = () => page.getByRole("dialog");
async function openAndContinueWith(address: string) {
  await userEvent.click(page.getByRole("button", { name: "Add environment" }));
  await userEvent.fill(page.getByPlaceholder("box.example.com"), address);
  await userEvent.click(dialog().getByRole("button", { name: "Continue" }));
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
  await expect.element(page.getByPlaceholder("box.example.com")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("Paste the code from this machine"), "PAIRCODE");
    await userEvent.click(dialog().getByRole("button", { name: "Pair" }));

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({
      host: "vm.example.ts.net",
      pairingCode: "PAIRCODE",
      expectedEnvironmentId: vm,
    });
  });

  it("asks only for an address, then only for what a machine behind a gateway needs", async () => {
    using _bridge = setup({ gateway: {} });
    mocks.beginGatewaySignIn.mockResolvedValue(
      AsyncResult.success(Option.some(signedIn("optional"))),
    );
    await using _screen = await render(<Owner />);

    await openAndContinueWith("box.example.com");
    expect(mocks.beginGatewaySignIn.mock.calls[0]![0]).toEqual({ host: "box.example.com" });
    await expect.element(dialog().getByText("Company sign-in")).toBeInTheDocument();
    await expect.element(dialog().getByText(/Reached Ada.s dev box/)).toBeInTheDocument();
    await expect
      .element(dialog().getByText("Signs you in with your company account"))
      .toBeInTheDocument();
    // No code is asked for unless the person would rather pair.
    await expect
      .element(page.getByPlaceholder("Paste the code from this machine"))
      .not.toBeInTheDocument();

    await userEvent.click(dialog().getByRole("button", { name: "Connect" }));
    await vi.waitFor(() => expect(mocks.completeGatewaySignIn).toHaveBeenCalledOnce());
    expect(mocks.completeGatewaySignIn.mock.calls[0]![0]).toMatchObject({
      signIn: { profileId: "profile-1" },
      grant: { kind: "proxy" },
    });
    // Saved, so the sign-in is the route's now and is not forgotten when the dialog closes.
    await expect.element(dialog()).not.toBeInTheDocument();
    expect(mocks.cancelGatewaySignIn).not.toHaveBeenCalled();
  });

  it("saves nothing over someone else's sign-in until the person agrees", async () => {
    using _bridge = setup({ gateway: {} });
    mocks.beginGatewaySignIn.mockResolvedValue(
      AsyncResult.success(Option.some(signedIn("optional"))),
    );
    // The machine is saved under another person. No confirmation is given in this test.
    mocks.completeGatewaySignIn.mockResolvedValue(AsyncResult.success(Option.none()));
    await using _screen = await render(<Owner />);

    await openAndContinueWith("box.example.com");
    await userEvent.click(dialog().getByRole("button", { name: "Connect" }));
    await vi.waitFor(() => expect(mocks.completeGatewaySignIn).toHaveBeenCalledOnce());
    expect(mocks.completeGatewaySignIn.mock.calls[0]![0]).toMatchObject({
      acceptAnotherAccount: false,
    });
    // Not agreed to: the dialog stays, the sign-in is kept for another try, nothing is retried.
    await expect.element(dialog().getByRole("button", { name: "Connect" })).toBeEnabled();
    expect(mocks.completeGatewaySignIn).toHaveBeenCalledOnce();
    expect(mocks.cancelGatewaySignIn).not.toHaveBeenCalled();
  });

  it("pairs through the gateway where the machine does not trust it, or the person prefers a code", async () => {
    using _bridge = setup({ gateway: {} });
    mocks.beginGatewaySignIn.mockResolvedValue(AsyncResult.success(Option.some(signedIn("none"))));
    await using _screen = await render(<Owner />);

    await openAndContinueWith("box.example.com");
    await expect.element(dialog().getByText("Pairing code needed")).toBeInTheDocument();
    await userEvent.fill(page.getByPlaceholder("Paste the code from this machine"), "ABC-123");
    await userEvent.click(dialog().getByRole("button", { name: "Pair" }));
    await vi.waitFor(() => expect(mocks.completeGatewaySignIn).toHaveBeenCalledOnce());
    expect(mocks.completeGatewaySignIn.mock.calls[0]![0]).toMatchObject({
      grant: { kind: "pairing", pairingCode: "ABC-123" },
    });
  });

  it("forgets a sign-in that is left unfinished", async () => {
    using _bridge = setup({ gateway: {} });
    mocks.beginGatewaySignIn.mockResolvedValue(
      AsyncResult.success(Option.some(signedIn("optional"))),
    );
    await using _screen = await render(<Owner />);

    await openAndContinueWith("box.example.com");
    await expect.element(dialog().getByText("Company sign-in")).toBeInTheDocument();
    // Another address is another machine.
    await userEvent.fill(page.getByPlaceholder("box.example.com"), "other.example.com");
    await vi.waitFor(() => expect(mocks.cancelGatewaySignIn).toHaveBeenCalledOnce());
    expect(mocks.cancelGatewaySignIn.mock.calls[0]![0]).toMatchObject({ profileId: "profile-1" });
    await expect.element(dialog().getByRole("button", { name: "Continue" })).toBeInTheDocument();
  });

  it("asks for a pairing code where it cannot sign in or nothing stands in front of the machine", async () => {
    // A browser tab has no place to keep a company sign-in apart, so it only pairs.
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openAndContinueWith("box.example.com");
    expect(mocks.beginGatewaySignIn).not.toHaveBeenCalled();
    await userEvent.fill(page.getByPlaceholder("Paste the code from this machine"), "ABC-123");
    await userEvent.click(dialog().getByRole("button", { name: "Pair" }));
    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toEqual({
      host: "box.example.com",
      pairingCode: "ABC-123",
    });
  });

  it("pairs at once from a pasted pairing link", async () => {
    using _bridge = setup({ gateway: {} });
    await using _screen = await render(<Owner />);

    await userEvent.click(page.getByRole("button", { name: "Add environment" }));
    await userEvent.fill(
      page.getByPlaceholder("box.example.com"),
      "https://box.example.com/pair#token=ABC-123",
    );
    await userEvent.click(dialog().getByRole("button", { name: "Pair" }));
    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.beginGatewaySignIn).not.toHaveBeenCalled();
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
});
