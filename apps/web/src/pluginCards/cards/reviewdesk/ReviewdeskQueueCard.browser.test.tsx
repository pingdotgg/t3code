import {
  EnvironmentId,
  ThreadId,
  type PluginCard,
  type PluginCardId,
  type ReviewdeskQueueRow,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "~/components/ui/toast";
import { act, render } from "../../../../test/render";
import { pluginCardRenderer } from "../../registry";
import { ReviewdeskQueueCard } from "./ReviewdeskQueueCard";

const testState = vi.hoisted(() => ({
  openLink: vi.fn<(url: string) => Promise<void>>(),
  runAction: vi.fn<(cardId: PluginCardId, actionId: string) => Promise<boolean>>(),
}));

vi.mock(import("../../../browser/useOpenLink"), () => ({
  useOpenLink: () => testState.openLink,
}));
vi.mock(import("../../core/usePluginCards"), async (original) => ({
  ...(await original()),
  usePostPluginCardMessage: () => async () => true,
  useRunPluginCardAction: () => testState.runAction,
}));

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const threadId = ThreadId.make("thread-queue");
const threadRef = { environmentId: EnvironmentId.make("env-1"), threadId };

type QueueCard = Extract<PluginCard, { kind: "reviewdesk.queue" }>;

const mine: ReviewdeskQueueRow = {
  ref: "group/app!51",
  title: "Retry card auth on timeout",
  url: "https://gitlab.example.com/group/app/-/merge_requests/51",
  role: "author",
  turn: { who: "you", name: "Ada" },
  why: { text: "Tove replied on your thread", at: "2026-12-01T10:00:00.000Z" },
  ballSince: "2026-11-28T12:00:00.000Z",
};

const theirs: ReviewdeskQueueRow = {
  ref: "group/web!7",
  title: "Round totals once",
  url: "https://gitlab.example.com/group/web/-/merge_requests/7",
  role: "reviewer",
  turn: { who: "them", name: "Priya" },
  why: null,
  ballSince: "2026-11-28T12:00:00.000Z",
};

function queueCard(data: Partial<QueueCard["data"]> = {}): QueueCard {
  return {
    id: "reviewdesk.queue:mine",
    threadId,
    kind: "reviewdesk.queue",
    placement: { type: "time", at: "2026-12-01T11:00:00.000Z" },
    updatedAt: "2026-12-01T11:55:00.000Z",
    actions: [{ id: "refresh", label: "Refresh", type: "command" }],
    data: {
      status: "ok",
      rows: [mine, theirs],
      total: 2,
      readAt: "2026-12-01T11:55:00.000Z",
      ...data,
    },
  };
}

const element = (card: QueueCard) => (
  <ReviewdeskQueueCard card={card} environmentId={threadRef.environmentId} threadRef={threadRef} />
);

function setup() {
  testState.openLink.mockReset().mockResolvedValue(undefined);
  testState.runAction.mockReset().mockResolvedValue(true);
  return vi.spyOn(Date, "now").mockReturnValue(NOW);
}

const renderCard = (card: QueueCard) => render(element(card), { router: false });

describe("ReviewdeskQueueCard", () => {
  it("is the renderer the timeline picks for reviewdesk.queue", () => {
    expect(pluginCardRenderer("reviewdesk.queue")).toBe(ReviewdeskQueueCard);
  });

  it("lists each merge request with its reason, who it waits on and its age", async () => {
    using _now = setup();
    await using screen = await renderCard(queueCard());

    const card = screen.getByRole("region", { name: "Whose turn" });
    await expect.element(card.getByText("Your turn · 2", { exact: true })).toBeVisible();
    await expect.element(card.getByText("read 5m ago", { exact: true })).toBeVisible();
    expect(card.getByRole("listitem").elements()).toHaveLength(2);
    await expect.element(card.getByText(mine.title, { exact: true })).toBeVisible();
    await expect
      .element(card.getByText("group/app!51 · Tove replied on your thread · 2h ago"))
      .toBeVisible();
    await expect.element(card.getByText(theirs.title, { exact: true })).toBeVisible();
    await expect.element(card.getByText("group/web!7 · waiting on Priya · 3d ago")).toBeVisible();
    expect(card.getByText(/more in reviewdesk/).query()).toBeNull();
  });

  it("says how many merge requests are not on the card", async () => {
    using _now = setup();
    await using screen = await renderCard(queueCard({ total: 53 }));

    await expect.element(screen.getByText("Your turn · 53", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("51 more in reviewdesk")).toBeVisible();
  });

  it("opens the merge request of the activated row", async () => {
    using _now = setup();
    await using screen = await renderCard(queueCard());

    await screen.getByRole("button", { name: "group/web!7 · Round totals once" }).click();
    expect(testState.openLink).toHaveBeenCalledExactlyOnceWith(theirs.url);
  });

  it("shows an error toast when the merge request cannot be opened", async () => {
    using _now = setup();
    testState.openLink.mockRejectedValue(new Error("No browser"));
    const toasted = Promise.withResolvers<unknown>();
    using _toast = vi.spyOn(toastManager, "add").mockImplementation((toast) => {
      toasted.resolve(toast);
      return "test-toast";
    });
    await using screen = await renderCard(queueCard());

    await screen.getByRole("button", { name: "group/app!51 · Retry card auth on timeout" }).click();
    expect(await toasted.promise).toEqual({
      type: "error",
      title: "Could not open the merge request",
      description: "No browser",
    });
  });

  it("says nothing is waiting when the queue is empty", async () => {
    using _now = setup();
    await using screen = await renderCard(queueCard({ rows: [], total: 0 }));

    await expect.element(screen.getByText("Nothing waiting on you", { exact: true })).toBeVisible();
    expect(screen.getByRole("listitem").query()).toBeNull();
    await expect.element(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
  });

  it("says reviewdesk could not be read and replaces that with the rows after Refresh", async () => {
    using _now = setup();
    await using screen = await renderCard(queueCard({ status: "failed", rows: [], total: 0 }));

    await expect
      .element(screen.getByText("Could not read reviewdesk", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText("reviewdesk did not answer. Refresh to try again."))
      .toBeVisible();
    expect(screen.getByText("Nothing waiting on you").query()).toBeNull();
    await screen.getByRole("button", { name: "Refresh" }).click();
    expect(testState.runAction).toHaveBeenCalledExactlyOnceWith("reviewdesk.queue:mine", "refresh");

    await screen.rerender(element(queueCard()));
    await expect.element(screen.getByText(mine.title, { exact: true })).toBeVisible();
    expect(screen.getByText("Could not read reviewdesk").query()).toBeNull();
  });

  it("keeps the rows and disables Refresh while a refresh is in flight", async () => {
    using _now = setup();
    const refresh = Promise.withResolvers<boolean>();
    testState.runAction.mockReturnValue(refresh.promise);
    await using screen = await renderCard(queueCard());

    const button = screen.getByRole("button", { name: "Refresh" });
    await button.click();
    expect(testState.runAction).toHaveBeenCalledExactlyOnceWith("reviewdesk.queue:mine", "refresh");
    await expect.element(button).toBeDisabled();
    await expect.element(screen.getByText(mine.title, { exact: true })).toBeVisible();

    await act(() => refresh.resolve(true));
    await expect.element(button).toBeEnabled();
  });
});
