import { ANOTHER_ADDRESS } from "@t3tools/client-runtime/link-request";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Result from "effect/Result";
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
  check: vi.fn(async (_address: string): Promise<unknown> => undefined),
  mint: vi.fn(),
  urls: null as readonly string[] | null,
}));

vi.mock(import("~/state/peerPairingCode"), () => ({ mintPairingCodeOn: mocks.mint }));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options?: { readonly label?: string }) =>
    options?.label === "check link address"
      ? mocks.check
      : options?.label === "pair link through a linked environment"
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
    useLinkableMachines: (() =>
      mocks.urls !== null
        ? [
            {
              environmentId: "vm",
              label: "Build Mac",
              connected: true,
              machine: "server",
              linked: false,
              connectOnly: false,
              urls: mocks.urls,
              saved: { enabled: true, connection: { phase: "connected" } },
            },
          ]
        : []) as never,
    useLinkThroughRoutes: (() => new Map()) as never,
    useLinkBackOffers: (() => ({ source: null, offerFor: () => ({ kind: "none" }) })) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "mac"
      ? { environmentId, label: "Studio" }
      : environmentId === "nucbox"
        ? { environmentId, label: "nucbox" }
        : null) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => (mocks.urls !== null ? Option.some({}) : Option.none())) as never,
  useEnvironmentScope: (() => mocks.urls !== null) as never,
  useEnvironmentScopeDenied: (() => false) as never,
}));

import { LinkEnvironmentDialog, type LinkEnvironmentPrefill } from "./LinkedEnvironmentsSettings";

const sourceId = EnvironmentId.make("mac");
const vmId = EnvironmentId.make("vm");

const through = {
  viaEnvironmentId: EnvironmentId.make("nucbox"),
  environmentId: vmId,
  label: "vm",
};

const savedUrls = ["http://build.example.ts.net:3773/"];

function renderDialog(
  prefill: Partial<LinkEnvironmentPrefill> = {},
  urls: readonly string[] | null = null,
) {
  mocks.urls = urls;
  mocks.check.mockReset();
  mocks.check.mockResolvedValue(AsyncResult.success({ environmentId: vmId, label: "Build Mac" }));
  mocks.mint.mockReset();
  mocks.mint.mockResolvedValue(Result.succeed("AUTO"));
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

    await userEvent.fill(page.getByPlaceholder("Paste the code"), "CODE");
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
    await userEvent.fill(page.getByPlaceholder("Paste the code"), "CODE");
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
      await userEvent.fill(page.getByPlaceholder("Paste the code"), "CODE");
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

  it("checks a saved origin before offering automatic pairing and waits for Link to mint", async () => {
    await using _screen = await renderDialog({}, savedUrls);
    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      "http://build.example.ts.net:3773",
    );
    mocks.check.mockResolvedValueOnce(
      AsyncResult.success({ environmentId: "other", label: "Build Mac" }),
    );
    await userEvent.click(page.getByRole("button", { name: "Check address" }));
    await expect.element(page.getByText(/a different machine responded/)).toBeVisible();
    await expect.element(page.getByPlaceholder("Paste the code")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Check address" }));
    await expect.element(page.getByText("Link Studio to Build Mac")).toBeVisible();
    expect(mocks.check).toHaveBeenCalledWith("http://build.example.ts.net:3773");
    expect(mocks.mint).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({
      url: "http://build.example.ts.net:3773/",
      expectedEnvironmentId: vmId,
      pairingCode: "AUTO",
    });
  });

  it("keeps a claimed identity out of manual pairing at an unfamiliar address", async () => {
    await using _screen = await renderDialog({}, savedUrls);
    const address = page.getByPlaceholder("https://box.example.ts.net");
    await userEvent.fill(address, "https://alias.example");
    await userEvent.click(page.getByRole("button", { name: "Check address" }));
    await expect
      .element(page.getByRole("button", { name: "Use saved connection to Build Mac" }))
      .toBeVisible();
    await userEvent.fill(page.getByPlaceholder("Paste the code"), "USER");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(mocks.mint).not.toHaveBeenCalled();
    expect(linkInput()).toMatchObject({
      url: "https://alias.example",
      pairingCode: "USER",
    });
    expect(linkInput()).not.toHaveProperty("expectedEnvironmentId");
    expect(linkInput()).not.toHaveProperty("expectedLabel");
  });

  it("keeps a typed address separate from a selected machine with no known route", async () => {
    await using _screen = await renderDialog({ choice: vmId }, []);
    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      "https://new.example",
    );
    await userEvent.fill(page.getByPlaceholder("Paste the code"), "USER");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));
    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ url: "https://new.example", pairingCode: "USER" });
    expect(linkInput()).not.toHaveProperty("expectedEnvironmentId");
    expect(linkInput()).not.toHaveProperty("expectedLabel");
  });

  it("allows manual pairing if the browser cannot reach an address the linking machine may reach", async () => {
    await using _screen = await renderDialog();

    await userEvent.fill(
      page.getByPlaceholder("https://box.example.ts.net"),
      "https://other.example",
    );
    mocks.check.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    await userEvent.click(page.getByRole("button", { name: "Check address" }));
    await userEvent.fill(page.getByPlaceholder("Paste the code"), "CODE");
    await userEvent.click(page.getByRole("button", { name: "Link", exact: true }));

    await vi.waitFor(() => expect(mocks.link).toHaveBeenCalledOnce());
    expect(linkInput()).toMatchObject({ url: "https://other.example" });
    expect(linkInput()).not.toHaveProperty("expectedEnvironmentId");
  });
});
