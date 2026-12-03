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
const studioId = EnvironmentId.make("studio");
const refusal =
  'Linked environments is off on that machine. Turn it on in its Settings → Labs, or set "linkedEnvironmentsEnabled": true in its ~/.t3/userdata/settings.json.';

const machine = (environmentId: EnvironmentId, label: string) => ({
  environmentId,
  label,
  machine: "laptop" as const,
  connected: true,
  connectOnly: false,
  linked: false,
  urls: [`https://${environmentId}.example.ts.net`],
});
const settings = (linkedEnvironmentsEnabled: boolean) => ({
  settings: { linkedEnvironmentsEnabled },
});

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      { environmentId: hostId, label: "Host", serverConfig: settings(true) },
      { environmentId: markId, label: "Mark's MacBook Air", serverConfig: settings(true) },
      { environmentId: studioId, label: "Studio", serverConfig: settings(false) },
    ],
  })) as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkableMachines: (() => [
    machine(markId, "Mark's MacBook Air"),
    machine(studioId, "Studio"),
  ]) as never,
  useLinkBackOffers: (() => ({ source: null, offerFor: () => ({ kind: "hidden" }) })) as never,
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
  useEnvironmentsWithScope: (() => new Set([markId, studioId])) as never,
}));
vi.mock(import("~/state/peerPairingCode"), () => ({
  mintPairingCodeOn: async () => Result.succeed("code"),
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => async () =>
    AsyncResult.failure(
      Cause.fail(new PeerLinkError({ reason: "disabled", message: refusal })),
    )) as never,
}));

import { LinkSeveralEnvironmentsDialog } from "./LinkSeveralEnvironments";

const row = (label: string) => page.getByRole("listitem").filter({ hasText: label });

describe("LinkSeveralEnvironmentsDialog", () => {
  it("names a machine with Linked environments off, and its details never toggle the row", async () => {
    await using _screen = await render(
      <LinkSeveralEnvironmentsDialog environmentId={hostId} open onOpenChange={() => {}} />,
    );

    await expect.element(page.getByText("Linked environments is off there")).toBeVisible();
    await expect.element(row("Studio").getByRole("checkbox")).toBeDisabled();

    const mark = row("Mark's MacBook Air").getByRole("checkbox");
    await mark.click();
    await page.getByRole("button", { name: "Link 1 machine" }).click();

    await expect
      .element(page.getByText("Linked environments is off", { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("Pairing code refused")).not.toBeInTheDocument();
    await expect.element(mark).toBeChecked();

    const details = page.getByRole("button", { name: "Details" });
    await details.click();
    await expect.element(details).toHaveAttribute("aria-expanded", "true");
    await expect.element(page.getByText(refusal)).toBeVisible();
    await page.getByRole("button", { name: "Copy details" }).click();
    await expect.element(mark).toBeChecked();
  });
});
