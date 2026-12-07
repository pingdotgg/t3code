import {
  EnvironmentId,
  iter8OpenCardKey,
  ThreadId,
  TurnItemId,
  type PluginCard,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { toastManager } from "~/components/ui/toast";
import type { OpenIter8ReviewResult } from "~/iter8/openIter8Review";
import { render } from "../../../test/render";
import { Iter8RoundCard } from "./Iter8RoundCard";
import { resetPageAutoOpenForTests } from "./iter8GittyCards.logic";

const testState = vi.hoisted(() => ({
  open: vi.fn<(url: string) => Promise<OpenIter8ReviewResult>>(),
}));

vi.mock(import("~/iter8/openIter8Review"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOpenIter8Review: () => testState.open,
}));
vi.mock(import("../core/usePluginCards"), () => ({
  usePluginCardAsset: () => ({ status: "loading" }),
  usePostPluginCardMessage: () => async () => true,
  useRunPluginCardAction: () => async () => true,
}));

const NOW = Date.parse("2026-12-05T10:00:00.000Z");
const threadId = ThreadId.make("thread-1");
const threadRef = { environmentId: EnvironmentId.make("env-1"), threadId };
const PAGE = "http://abc123.localhost:3990";

type RoundCard = Extract<PluginCard, { kind: "iter8.round" }>;

function setup() {
  resetPageAutoOpenForTests();
  testState.open.mockReset().mockResolvedValue({ kind: "opened", tabId: "tab_1" });
}

const roundCard = (): RoundCard => ({
  id: "iter8.round:R3",
  threadId,
  kind: "iter8.round",
  placement: { type: "time", at: new Date(NOW - 600_000).toISOString() },
  updatedAt: new Date(NOW - 600_000).toISOString(),
  actions: [],
  data: { round: 3, page: PAGE, pagePath: "/digest.html", notes: [] },
});

const pageOpenedCard = (updatedAgoMs = 0, turnItem = "tool-1"): RoundCard => ({
  ...roundCard(),
  id: `iter8.round:${iter8OpenCardKey(turnItem, `${PAGE}/digest.html`)}`,
  placement: { type: "turnItem", turnItemId: TurnItemId.make(turnItem) },
  updatedAt: new Date(NOW - updatedAgoMs).toISOString(),
});

const rowAgo = (ageMs: number) => new Date(NOW - ageMs).toISOString();

const element = (card: RoundCard, createdAt?: string) => (
  <Iter8RoundCard
    card={card}
    {...(createdAt === undefined ? {} : { createdAt })}
    environmentId={threadRef.environmentId}
    threadRef={threadRef}
  />
);

describe("Iter8RoundCard", () => {
  it("opens the page beside chat when the button is clicked", async () => {
    setup();
    await using screen = await render(element(roundCard()), { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Open page beside chat" }));
    await vi.waitFor(() => expect(testState.open).toHaveBeenCalledWith(`${PAGE}/digest.html`));
    expect(testState.open).toHaveBeenCalledTimes(1);
  });

  it("says why in a toast when the thread cannot open previews", async () => {
    setup();
    testState.open.mockResolvedValue({ kind: "unavailable", reason: "no-preview" });
    using toast = vi.spyOn(toastManager, "add");
    await using screen = await render(element(roundCard()), { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Open page beside chat" }));
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0]?.[0]).toMatchObject({
      type: "error",
      title: "Could not open the page",
      description: "No preview is available in this thread.",
    });
  });

  it("shows the open error in a toast", async () => {
    setup();
    testState.open.mockResolvedValue({ kind: "failed", message: "The browser host is down." });
    using toast = vi.spyOn(toastManager, "add");
    await using screen = await render(element(roundCard()), { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Open page beside chat" }));
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0]?.[0]).toMatchObject({ description: "The browser host is down." });
  });

  it("opens the page by itself when a page-opened card's row has just arrived, once per card", async () => {
    setup();
    using _now = vi.spyOn(Date, "now").mockReturnValue(NOW);
    const card = pageOpenedCard();
    await using screen = await render(element(card, rowAgo(5_000)), { router: false });
    await vi.waitFor(() => expect(testState.open).toHaveBeenCalledWith(`${PAGE}/digest.html`));

    await screen.rerender(
      element({ ...card, updatedAt: new Date(NOW - 4_000).toISOString() }, rowAgo(5_000)),
    );
    await screen.unmount();
    await using remounted = await render(element(card, rowAgo(5_000)), { router: false });
    await expect.element(remounted.getByText("Review of /digest.html")).toBeVisible();
    expect(testState.open).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["exactly 120,000 ms old", rowAgo(120_000)],
    ["older", rowAgo(3_600_000)],
    ["missing", undefined],
    ["in the future", rowAgo(-5_000)],
    ["malformed", "yesterday"],
  ])(
    "does not open a page-opened card whose row time is %s until the button is clicked",
    async (_label, createdAt) => {
      setup();
      using _now = vi.spyOn(Date, "now").mockReturnValue(NOW);
      await using screen = await render(element(pageOpenedCard(), createdAt), { router: false });
      await expect.element(screen.getByText("Review of /digest.html")).toBeVisible();
      expect(testState.open).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole("button", { name: "Open page beside chat" }));
      await vi.waitFor(() => expect(testState.open).toHaveBeenCalledTimes(1));
    },
  );

  it("does not open a card with a fresh updatedAt but an old row, as after a server restart", async () => {
    setup();
    using _now = vi.spyOn(Date, "now").mockReturnValue(NOW);
    await using screen = await render(element(pageOpenedCard(0), rowAgo(600_000)), {
      router: false,
    });
    await expect.element(screen.getByText("Review of /digest.html")).toBeVisible();
    expect(testState.open).not.toHaveBeenCalled();
  });

  it("does not open anything by itself for an ordinary round card", async () => {
    setup();
    using _now = vi.spyOn(Date, "now").mockReturnValue(NOW);
    await using screen = await render(
      element({ ...roundCard(), updatedAt: new Date(NOW).toISOString() }, rowAgo(0)),
      {
        router: false,
      },
    );
    await expect
      .element(screen.getByRole("button", { name: "Open page beside chat" }))
      .toBeVisible();
    expect(testState.open).not.toHaveBeenCalled();
  });

  it("stays quiet when an automatic open finds no preview", async () => {
    setup();
    testState.open.mockResolvedValue({ kind: "unavailable", reason: "no-preview" });
    using _now = vi.spyOn(Date, "now").mockReturnValue(NOW);
    using toast = vi.spyOn(toastManager, "add");
    await using screen = await render(element(pageOpenedCard(), rowAgo(1_000)), { router: false });
    await vi.waitFor(() => expect(testState.open).toHaveBeenCalledTimes(1));
    await expect.element(screen.getByText("Review of /digest.html")).toBeVisible();
    expect(toast).not.toHaveBeenCalled();
  });
});
