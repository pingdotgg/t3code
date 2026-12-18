import { ANOTHER_ADDRESS } from "@t3tools/client-runtime/link-request";
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { AsyncResult } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  link: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  pairThrough: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  through: { allowed: false },
  discovery: { showReturnTarget: true },
  mint: vi.fn(),
}));

vi.mock(import("~/state/peerPairingCode"), () => ({ mintPairingCodeOn: mocks.mint }));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) =>
    options?.label === "pair link through a linked environment"
      ? mocks.pairThrough
      : mocks.link) as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const machine = (id: string) => ({
    environmentId: id,
    label: id === "mac" ? "Studio" : "Workstation",
    machine: "server",
    connected: true,
    linked: false,
    saved: { enabled: true, connection: { phase: "connected" } },
    urls: id === "mac" ? ["http://192.168.1.10:3773/"] : ["https://workstation.example.com/"],
  });
  const denied = Atom.make(false);
  const allowed = Atom.make(true);
  return {
    ...actual,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      pairLink: {
        ...actual.peerLinkEnvironment.pairLink,
        permissionAtom: () => (mocks.through.allowed ? allowed : denied),
      },
    },
    useLinkableMachines: ((id: string) =>
      id === "mac"
        ? [machine("vm")]
        : mocks.discovery.showReturnTarget
          ? [machine("mac")]
          : []) as never,
    useLinkThroughRoutes: (() => new Map()) as never,
    useLinkBackOffers: ((id: string) => ({
      automaticSource: null,
      offerFor: (target: string | null) => ({
        kind: id === "mac" && target === "vm" ? "offered" : "hidden",
      }),
    })) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === null ? null : { environmentId, label: environmentId }) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => Option.some({})) as never,
  useEnvironmentScope: (() => true) as never,
}));

import { LinkEnvironmentDialog, type LinkEnvironmentPrefill } from "./LinkedEnvironmentsSettings";

const sourceId = EnvironmentId.make("mac");
const vmId = EnvironmentId.make("vm");

const through = {
  viaEnvironmentId: EnvironmentId.make("nucbox"),
  environmentId: vmId,
  label: "vm",
};

function renderDialog(prefill: Partial<LinkEnvironmentPrefill> = {}, environmentId = sourceId) {
  mocks.mint.mockReset().mockResolvedValue(Result.succeed("AUTOMATIC"));
  mocks.link.mockReset();
  // Settles as a cancelled link, so the dialog stays quiet once the request is seen.
  mocks.link.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
  mocks.pairThrough.mockReset();
  mocks.pairThrough.mockResolvedValue(
    AsyncResult.success({
      type: "credential",
      urls: ["https://vm.other.example"],
      environmentId: vmId,
      label: "vm",
      credential: "MINTED",
    }),
  );
  mocks.through.allowed = prefill.through !== undefined;
  mocks.discovery.showReturnTarget = true;
  return render(
    <AppAtomRegistryProvider>
      <LinkEnvironmentDialog
        environmentId={environmentId}
        open
        onOpenChange={() => {}}
        prefill={{
          choice: ANOTHER_ADDRESS,
          address: "https://vm.example.ts.net",
          expected: { environmentId: vmId, label: "vm" },
          ...prefill,
        }}
      />
    </AppAtomRegistryProvider>,
  );
}

const linkInput = () =>
  (mocks.link.mock.calls[0]![0] as { readonly input: Record<string, unknown> }).input;

describe("LinkEnvironmentDialog", () => {
  it.each([true, false])(
    "keeps the first link and names the return target (discoverable: %s)",
    async (showReturnTarget) => {
      await using _screen = await renderDialog({ choice: vmId, address: "" });
      mocks.link.mockResolvedValueOnce(
        AsyncResult.success({ environmentId: vmId, label: "Workstation" }),
      );
      const link = page.getByRole("button", { name: "Link", exact: true });
      const address = page.getByPlaceholder("https://box.example.ts.net");
      await userEvent.click(page.getByRole("checkbox"));
      await userEvent.click(link);
      await expect.element(address).toBeVisible();
      expect(mocks.mint).toHaveBeenCalledOnce();
      expect(mocks.mint).toHaveBeenCalledWith(vmId, "approval-required");
      expect(mocks.link).toHaveBeenCalledOnce();
      mocks.discovery.showReturnTarget = showReturnTarget;
      await userEvent.fill(address, "https://studio.example.com");
      await userEvent.fill(
        page.getByPlaceholder(
          showReturnTarget ? "Paste the code" : "From Sharing & access there, or t3 pair",
        ),
        "RETURN",
      );
      await userEvent.click(link);
      await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledTimes(2));
      expect(mocks.link.mock.calls[1]![0]).toEqual({
        environmentId: vmId,
        input: {
          url: "https://studio.example.com",
          expectedEnvironmentId: sourceId,
          expectedLabel: showReturnTarget ? "Studio" : "mac",
          pairingCode: "RETURN",
          access: "approval-required",
        },
      });
      expect(mocks.mint).toHaveBeenCalledOnce();
    },
  );

  it("links a picked machine at a typed address without naming it", async () => {
    await using _screen = await renderDialog({ choice: sourceId, address: "" }, vmId);
    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      "http://127.0.0.1:43773",
    );
    await userEvent.fill(page.getByPlaceholder("Paste the code"), "PASTED");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toEqual({
      url: "http://127.0.0.1:43773",
      pairingCode: "PASTED",
      access: "approval-required",
    });
  });

  it("links a map machine at its reported address only if that address answers as it", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(page.getByPlaceholder("From Sharing & access there, or t3 pair"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({
      url: "https://vm.example.ts.net",
      expectedEnvironmentId: vmId,
      expectedLabel: "vm",
    });
  });

  it("still names the map machine when its address only gains surrounding spaces", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      " https://vm.example.ts.net ",
    );
    await userEvent.fill(page.getByPlaceholder("From Sharing & access there, or t3 pair"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ expectedEnvironmentId: vmId });
  });

  it("links again at every address the source saved, with a code got there or through a link", async () => {
    const saved = {
      address: "https://vm.lan",
      alternateAddresses: ["https://vm.example.ts.net"],
      saved: true,
    };
    {
      await using _screen = await renderDialog(saved);
      await userEvent.fill(
        page.getByPlaceholder("From Sharing & access there, or t3 pair"),
        "CODE",
      );
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
      expect(linkInput()).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "CODE",
      });
    }
    {
      await using _screen = await renderDialog({ ...saved, through });
      await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
      await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
      expect(linkInput()).toMatchObject({
        url: "https://vm.lan",
        alternateUrls: ["https://vm.example.ts.net"],
        expectedEnvironmentId: vmId,
        pairingCode: "MINTED",
      });
    }
  });

  it("links a new link through another machine at that machine's addresses for it", async () => {
    await using _screen = await renderDialog({ through });
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(mocks.pairThrough).toHaveBeenCalledWith({
      environmentId: through.viaEnvironmentId,
      input: { environmentId: vmId, access: "approval-required" },
    });
    expect(linkInput()).toMatchObject({
      url: "https://vm.other.example",
      expectedEnvironmentId: vmId,
      pairingCode: "MINTED",
    });
    expect(linkInput()).not.toHaveProperty("alternateUrls");
  });

  it("links a typed address alone", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      "https://other.example",
    );
    await userEvent.fill(page.getByPlaceholder("From Sharing & access there, or t3 pair"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ url: "https://other.example" });
    expect(linkInput()).not.toHaveProperty("expectedEnvironmentId");
  });
});
