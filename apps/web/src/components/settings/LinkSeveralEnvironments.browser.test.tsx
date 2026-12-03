import { EnvironmentId, PeerLinkError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Result from "effect/Result";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";

const hostId = EnvironmentId.make("host");
const markId = EnvironmentId.make("mark");
const longRefusal =
  "The pairing code was refused by Mark's MacBook Air: the OAuth client registration endpoint at https://mark.example.ts.net/oauth/register answered 400 invalid_client_metadata because the code had already been used or had expired before this request reached it.";
const backRefusal = "Host refused the pairing code from Mark's MacBook Air.";

const machine = (environmentId: EnvironmentId, label: string) => ({
  environmentId,
  label,
  machine: "laptop" as const,
  connected: true,
  connectOnly: false,
  linked: false,
  urls: [`https://${environmentId}.example.ts.net`],
});
const refused = (message: string) =>
  AsyncResult.failure(Cause.fail(new PeerLinkError({ reason: "pairing_rejected", message })));

const scenario = vi.hoisted(() => ({ linkBack: false }));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [{ environmentId: hostId, label: "Host" }],
  })) as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkableMachines: (() => [machine(markId, "Mark's MacBook Air")]) as never,
  useLinkBackOffers: (() =>
    scenario.linkBack
      ? { source: machine(hostId, "Host"), offerFor: () => ({ kind: "offered" }) }
      : { source: null, offerFor: () => ({ kind: "hidden" }) }) as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: { links: [] },
    error: null,
    isPending: false,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: (() => new Set([markId])) as never,
}));
vi.mock(import("~/state/peerPairingCode"), () => ({
  mintPairingCodeOn: async () => Result.succeed("code"),
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: ((_atom: unknown, options: { readonly label: string }) => async () =>
    options.label === "link environment back"
      ? refused(backRefusal)
      : scenario.linkBack
        ? AsyncResult.success({})
        : refused(longRefusal)) as never,
}));

import { LinkSeveralEnvironmentsDialog } from "./LinkSeveralEnvironments";

const row = page.getByRole("listitem").filter({ hasText: "Mark's MacBook Air" });

async function linkMark() {
  const mark = row.getByRole("checkbox");
  await mark.click();
  await page.getByRole("button", { name: "Link 1 machine" }).click();
  return mark;
}

describe("LinkSeveralEnvironmentsDialog", () => {
  it("keeps a long failure detail on its own line, and Details and Copy never toggle the row", async () => {
    scenario.linkBack = false;
    await using _screen = await render(
      <LinkSeveralEnvironmentsDialog environmentId={hostId} open onOpenChange={() => {}} />,
    );
    using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

    const mark = await linkMark();
    await expect.element(row.getByText("Pairing code refused")).toBeVisible();
    await expect.element(mark).toBeChecked();

    const detail = row.getByText(longRefusal);
    await expect.element(detail).toBeVisible();
    const detailElement = detail.element() as HTMLElement;
    const rowElement = row.element() as HTMLElement;
    expect(rowElement.querySelector("label")?.textContent).not.toContain(longRefusal);
    expect(detailElement.scrollWidth).toBeGreaterThan(detailElement.clientWidth);
    expect(detailElement.getBoundingClientRect().height).toBeLessThan(24);

    const details = row.getByRole("button", { name: "Details" });
    await expect.element(details).toHaveAttribute("aria-expanded", "false");
    await details.click();
    await expect.element(details).toHaveAttribute("aria-expanded", "true");
    expect(detailElement.scrollWidth).toBeLessThanOrEqual(detailElement.clientWidth);
    expect(detailElement.getBoundingClientRect().height).toBeGreaterThan(24);
    await expect.element(mark).toBeChecked();

    await row.getByRole("button", { name: "Copy details" }).click();
    await expect.element(row.getByRole("button", { name: "Copied details" })).toBeVisible();
    expect(write).toHaveBeenCalledWith(longRefusal);
    await expect.element(mark).toBeChecked();
  });

  it("shows a link-back failure detail on its own line below the row", async () => {
    scenario.linkBack = true;
    await using _screen = await render(
      <LinkSeveralEnvironmentsDialog environmentId={hostId} open onOpenChange={() => {}} />,
    );

    await page.getByText("Also link each machine back to Host").click();
    await linkMark();

    await expect.element(row.getByText("Linked one way")).toBeVisible();
    const detail = row.getByText(`Could not link back: ${backRefusal}`);
    await expect.element(detail).toBeVisible();
    expect((row.element() as HTMLElement).querySelector("label")?.textContent).not.toContain(
      backRefusal,
    );
    await expect.element(row.getByRole("button", { name: "Details" })).toBeVisible();
    await expect.element(row.getByRole("button", { name: "Copy details" })).toBeVisible();
  });
});
