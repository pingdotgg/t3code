import { ANOTHER_ADDRESS } from "@t3tools/client-runtime/link-request";
import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  link: vi.fn(async (_request: unknown): Promise<unknown> => undefined),
}));

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => mocks.link) as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const denied = Atom.make(false);
  return {
    ...actual,
    peerLinkEnvironment: {
      ...actual.peerLinkEnvironment,
      pairLink: { ...actual.peerLinkEnvironment.pairLink, permissionAtom: () => denied },
    },
    useLinkableMachines: (() => []) as never,
    useLinkThroughRoutes: (() => new Map()) as never,
    useLinkBackOffers: (() => ({ source: null, offerFor: () => ({ kind: "none" }) })) as never,
  };
});
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() => null) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => Option.none()) as never,
  useEnvironmentScope: (() => false) as never,
}));

import { LinkEnvironmentDialog } from "./LinkedEnvironmentsSettings";

const sourceId = EnvironmentId.make("mac");
const vmId = EnvironmentId.make("vm");

function renderDialog() {
  mocks.link.mockReset();
  // Settles as a cancelled link, so the dialog stays quiet once the request is seen.
  mocks.link.mockResolvedValue(AsyncResult.failure(Cause.interrupt()));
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
