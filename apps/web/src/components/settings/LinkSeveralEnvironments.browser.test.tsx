import { EnvironmentId } from "@t3tools/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";

const mocks = vi.hoisted(() => ({ discovering: false, mint: vi.fn(), link: vi.fn() }));
vi.mock(import("~/state/peerPairingCode"), () => ({ mintPairingCodeOn: mocks.mint }));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => mocks.link) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({ data: { links: [] }, error: null, refresh: vi.fn() })) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: (environments) =>
    new Set(environments.map(({ environmentId }) => environmentId)),
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [{ environmentId: "source", label: "Studio" }],
  })) as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkableMachines: (() => [
    {
      environmentId: "target",
      label: "Workstation",
      machine: "server",
      linked: false,
      connected: true,
      urls: ["https://workstation.example.com/"],
    },
  ]) as never,
  useLinkBackOffers: (() => ({
    automaticSource: mocks.discovering ? null : { environmentId: "source", label: "Studio" },
    offerFor: () => ({ kind: "offered" }),
  })) as never,
}));

import { LinkSeveralEnvironmentsDialog } from "./LinkSeveralEnvironments";

it("does not silently link one way when the selected return route disappears", async () => {
  const dialog = () => (
    <LinkSeveralEnvironmentsDialog
      open
      environmentId={EnvironmentId.make("source")}
      preset={[EnvironmentId.make("target")]}
      onOpenChange={() => {}}
    />
  );
  await using screen = await render(dialog());
  const returnLink = page.getByRole("checkbox", { name: /Also link each machine back/ });
  const submit = page.getByRole("button", { name: "Link 1 machine" });
  await userEvent.click(returnLink);
  await expect.element(submit).toBeEnabled();
  mocks.discovering = true;
  try {
    await screen.rerender(dialog());
    await expect.element(returnLink).toBeChecked();
    await expect.element(submit).toBeDisabled();
    await expect.element(page.getByText(/The return address is unavailable/)).toBeVisible();
    expect(mocks.mint).not.toHaveBeenCalled();
    await userEvent.click(returnLink);
    await expect.element(submit).toBeEnabled();
  } finally {
    mocks.discovering = false;
  }
});
