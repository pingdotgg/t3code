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

const machine = (environmentId: EnvironmentId, label: string) => ({
  environmentId,
  label,
  machine: "laptop" as const,
  connected: true,
  connectOnly: false,
  linked: false,
  urls: [`https://${environmentId}.example.ts.net`],
});

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [{ environmentId: hostId, label: "Host" }],
  })) as never,
}));
vi.mock(import("~/state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkableMachines: (() => [machine(markId, "Mark's MacBook Air")]) as never,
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
  useEnvironmentsWithScope: (() => new Set([markId])) as never,
}));
vi.mock(import("~/state/peerPairingCode"), () => ({
  mintPairingCodeOn: async () => Result.succeed("code"),
}));
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => async () =>
    AsyncResult.failure(
      Cause.fail(new PeerLinkError({ reason: "pairing_rejected", message: longRefusal })),
    )) as never,
}));

import { LinkSeveralEnvironmentsDialog } from "./LinkSeveralEnvironments";

const row = page.getByRole("listitem").filter({ hasText: "Mark's MacBook Air" });

describe("LinkSeveralEnvironmentsDialog", () => {
  it("wraps a long failure detail inside its column instead of running under the status", async () => {
    await using _screen = await render(
      <LinkSeveralEnvironmentsDialog environmentId={hostId} open onOpenChange={() => {}} />,
    );

    await row.getByRole("checkbox").click();
    await page.getByRole("button", { name: "Link 1 machine" }).click();

    const status = row.getByText("Pairing code refused");
    await expect.element(status).toBeVisible();
    const detail = row.getByText(longRefusal).element() as HTMLElement;
    expect(detail.scrollWidth).toBeLessThanOrEqual(detail.clientWidth);
    expect(detail.getBoundingClientRect().right).toBeLessThanOrEqual(
      status.element().getBoundingClientRect().left,
    );
  });
});
