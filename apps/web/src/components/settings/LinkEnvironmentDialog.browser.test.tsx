import { ANOTHER_ADDRESS } from "@t3tools/client-runtime/link-request";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  link: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  pairThrough: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
  through: { allowed: false },
}));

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
    useLinkableMachines: (() => []) as never,
    useLinkThroughRoutes: (() => new Map()) as never,
    useLinkBackOffers: (() => ({ source: null, offerFor: () => ({ kind: "none" }) })) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "nucbox" ? { environmentId, label: "nucbox" } : null) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => Option.none()) as never,
  useEnvironmentScope: (() => false) as never,
}));

import { LinkEnvironmentDialog, type LinkEnvironmentPrefill } from "./LinkedEnvironmentsSettings";

const sourceId = EnvironmentId.make("mac");
const vmId = EnvironmentId.make("vm");

const through = {
  viaEnvironmentId: EnvironmentId.make("nucbox"),
  environmentId: vmId,
  label: "vm",
};

function renderDialog(prefill: Partial<LinkEnvironmentPrefill> = {}) {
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
  return render(
    <AppAtomRegistryProvider>
      <LinkEnvironmentDialog
        environmentId={sourceId}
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

  it("says why Link is off after a changed address cleared the pasted code", async () => {
    await using _screen = await renderDialog();
    const code = page.getByPlaceholder("From Sharing & access there, or t3 pair");
    const link = page.getByRole("button", { name: "Link", exact: true });
    const cleared = page.getByText("the pairing code was cleared", { exact: false });

    await userEvent.fill(code, "CODE");
    await expect.element(link).toBeEnabled();
    await expect.element(cleared).not.toBeInTheDocument();

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      "http://127.0.0.1:3774",
    );
    await expect.element(code).toHaveValue("");
    await expect.element(link).toBeDisabled();
    await expect.element(cleared).toBeVisible();

    await userEvent.fill(code, "CODE");
    await expect.element(cleared).not.toBeInTheDocument();
    await userEvent.click(link);
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ url: "http://127.0.0.1:3774", pairingCode: "CODE" });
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
