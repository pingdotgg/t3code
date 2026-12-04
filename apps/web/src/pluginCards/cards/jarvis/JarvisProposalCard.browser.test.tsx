import {
  EnvironmentId,
  PluginCardError,
  ThreadId,
  type JarvisCard,
  type PluginCard,
  type PluginThreadCards,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { TimelineRowCtx } from "~/components/chat/timelineRowContext";
import { useComposerDraftStore } from "~/composerDraftStore";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../../test/render";
import { JARVIS_CANCEL_HOLD_MS, JarvisProposalCard } from "./JarvisProposalCard";

type RunInput = {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly threadId: string; readonly cardId: string; readonly actionId: string };
};
type RunResult = AsyncResult.AsyncResult<unknown, unknown>;

const testState = vi.hoisted(() => ({
  runAction: vi.fn<(value: RunInput) => Promise<RunResult>>(),
  threadCards: null as PluginThreadCards | null,
}));

vi.mock(import("../../../state/use-atom-command"), () => ({
  useAtomCommand: (() => testState.runAction) as never,
}));
vi.mock(import("../../../rpc/pluginCards"), () => ({
  runPluginCardAction: {} as never,
}));
vi.mock(import("../../core/usePluginCards"), () => ({
  usePluginThreadCards: () => testState.threadCards,
}));

const threadId = ThreadId.make("thread-jarvis");
const threadRef = { environmentId: EnvironmentId.make("env-1"), threadId };
const HASH = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const OTHER_HASH = "60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752";
const PROPOSED_AT = "2026-12-01T08:02:11.120Z";

type ProposalCard = Extract<PluginCard, { kind: "jarvis.proposal" }>;

function proposal(overrides: Partial<JarvisCard> = {}, updatedAt = PROPOSED_AT): ProposalCard {
  const card: JarvisCard = {
    id: "card-retry",
    threadId,
    kind: "retry-pipeline",
    title: "Retry pipeline 4567",
    source: "group/app",
    ask: "Retries the failed jobs of pipeline 4567.",
    context: null,
    options: [],
    effectText: "glab ci retry 4567",
    effectHash: HASH,
    state: "proposed",
    reason: "I'd retry it. The failure was a runner timeout.",
    proposedAt: PROPOSED_AT,
    decidedAt: null,
    settledAt: null,
    expiresAt: null,
    outcome: null,
    ...overrides,
  };
  return {
    id: `jarvis.proposal:${card.id}`,
    threadId,
    kind: "jarvis.proposal",
    placement: { type: "time", at: card.proposedAt },
    updatedAt,
    actions:
      card.state === "proposed"
        ? [
            { id: `confirm:${card.effectHash}`, label: "Confirm", type: "command" },
            { id: `cancel:${card.effectHash}`, label: "Cancel", type: "command" },
          ]
        : [],
    data: { card },
  };
}

const sessionReply = (overrides: Partial<JarvisCard> = {}) =>
  proposal({
    id: "card-session",
    kind: "reply",
    title: "Answer for remote config bundle",
    source: "example-mobile · remote config bundle",
    options: [
      { label: "Retry on next foreground", description: null, suggested: true },
      { label: "Wait for next start", description: null, suggested: false },
      { label: "Retry once, then wait", description: null, suggested: false },
    ],
    effectText: "Retry on next foreground",
    context: {
      author: "Claude Code",
      location: "work:2.1",
      at: "2026-12-01T08:01:00.000Z",
      text: "If that download fails, should it retry on the next foreground?",
    },
    ...overrides,
  });

function setup(threadCards: ReadonlyArray<PluginCard> | null = null) {
  testState.runAction.mockReset().mockReturnValue(new Promise(() => {}));
  testState.threadCards = threadCards === null ? null : { threadId, cards: [...threadCards] };
  useComposerDraftStore.getState().setPrompt(threadRef, "");
}

function inTimeline(ui: ReactNode) {
  return (
    <TimelineRowCtx value={{ timestampFormat: "24-hour" } as never}>
      <input aria-label="Elsewhere" />
      {ui}
    </TimelineRowCtx>
  );
}

const renderCard = (card: ProposalCard) =>
  render(
    inTimeline(
      <JarvisProposalCard
        card={card}
        environmentId={threadRef.environmentId}
        threadRef={threadRef}
      />,
    ),
    { router: false },
  );

const ranActionIds = () => testState.runAction.mock.calls.map(([value]) => value.input.actionId);

describe("JarvisProposalCard", () => {
  it("renders the proposed card's anatomy", async () => {
    setup();
    await using screen = await renderCard(sessionReply());
    const card = screen.getByRole("region", { name: "Session waiting" });
    await expect.element(card).toBeVisible();
    await expect.element(card.getByText("example-mobile · remote config bundle")).toBeVisible();
    await expect.element(card.getByText("Answer for remote config bundle")).toBeVisible();
    await expect.element(card.getByText("Claude Code")).toBeVisible();
    await expect.element(card.getByText("work:2.1")).toBeVisible();
    await expect
      .element(card.getByText("If that download fails, should it retry on the next foreground?"))
      .toBeVisible();
    await expect.element(card.getByText("What runs")).toBeVisible();
    await expect
      .element(card.getByText("I'd retry it. The failure was a runner timeout."))
      .toBeVisible();
    await expect.element(card.getByText("Retries the failed jobs of pipeline 4567.")).toBeVisible();
    await expect.element(card.getByRole("button", { name: "Send answer" })).toBeEnabled();
    await expect.element(card.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await expect.element(card.getByRole("button", { name: "Tell Jarvis…" })).toBeVisible();
    const chips = card.getByRole("group", { name: "Answers" }).getByRole("button");
    expect(chips.elements().map((chip) => chip.getAttribute("aria-keyshortcuts"))).toEqual([
      "1",
      "2",
      "3",
      null,
    ]);
    await expect
      .element(card.getByRole("button", { name: "Retry on next foreground" }))
      .toHaveAttribute("aria-pressed", "true");
  });

  it("labels a review reply's effect as Your reply", async () => {
    setup();
    await using screen = await renderCard(
      proposal({ kind: "review-reply", effectText: "Owners decide." }),
    );
    await expect.element(screen.getByText("Your reply")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Post reply" })).toBeVisible();
  });

  it("renders effectText byte for byte", async () => {
    setup();
    const effectText = "glab  ci retry\n  4567 ";
    await using screen = await renderCard(proposal({ effectText }));
    const effect = screen.container.querySelector("[data-jarvis-effect]");
    expect(effect?.textContent).toBe(effectText);
    expect(effect?.childNodes).toHaveLength(1);
    expect(effect?.classList.contains("whitespace-pre-wrap")).toBe(true);
  });

  it("never focuses Confirm, and Enter on the card body sends nothing", async () => {
    setup();
    await using screen = await renderCard(proposal());
    const retry = screen.getByRole("button", { name: "Retry", exact: true }).element();
    expect(document.activeElement).not.toBe(retry);
    const body = screen.container.querySelector<HTMLElement>("[data-jarvis-fold='card'] > div");
    await act(() => body?.focus());
    expect(document.activeElement).toBe(body);
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await userEvent.keyboard("1");
    expect(testState.runAction).not.toHaveBeenCalled();
  });

  it("sends the confirm id once on a double click and shows Queued while it waits", async () => {
    setup();
    await using screen = await renderCard(proposal());
    await screen.getByRole("button", { name: "Retry", exact: true }).dblClick();
    expect(testState.runAction).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: { threadId, cardId: "jarvis.proposal:card-retry", actionId: `confirm:${HASH}` },
    });
    await expect.element(screen.getByText("Queued")).toBeVisible();
    expect(screen.getByText("Queued").element().closest("[role='status']")).not.toBeNull();
    await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });

  it("stays Queued after Jarvis answers until the card leaves proposed, then shows Sending…", async () => {
    setup();
    testState.runAction.mockResolvedValue(AsyncResult.success(undefined));
    await using screen = await renderCard(proposal());
    await screen.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.element(screen.getByText("Queued")).toBeVisible();
    await screen.rerender(
      inTimeline(
        <JarvisProposalCard
          card={proposal({ state: "executing", decidedAt: "2026-12-01T08:05:00.000Z" })}
          environmentId={threadRef.environmentId}
          threadRef={threadRef}
        />,
      ),
    );
    await expect.element(screen.getByText("Sending…")).toBeVisible();
    expect(screen.getByText("Queued").query()).toBeNull();
  });

  it("folds a succeeded card to Delivered", async () => {
    setup();
    await using screen = await renderCard(
      proposal({
        state: "succeeded",
        settledAt: "2026-12-01T08:06:00.000Z",
        outcome: { status: "succeeded", detail: null, receiptUrl: null },
      }),
    );
    const status = screen.getByRole("status");
    await expect
      .element(status.getByText("Delivered · Retry pipeline 4567", { exact: true }))
      .toBeVisible();
    expect(screen.getByRole("link").query()).toBeNull();
  });

  it("reads a succeeded review reply as posted to its source with a View thread link", async () => {
    setup();
    const receiptUrl = "https://gitlab.example.com/group/project/-/merge_requests/46852#note_1";
    await using screen = await renderCard(
      proposal({
        kind: "review-reply",
        source: "group/project!46852",
        state: "succeeded",
        outcome: { status: "succeeded", detail: null, receiptUrl },
      }),
    );
    await expect
      .element(
        screen.getByRole("status").getByText("Posted to group/project!46852", { exact: true }),
      )
      .toBeVisible();
    const link = screen.getByRole("link", { name: "View thread" });
    await expect.element(link).toHaveAttribute("href", receiptUrl);
    await expect.element(link).toHaveAttribute("target", "_blank");
    await expect.element(link).toHaveAttribute("rel", "noreferrer");
    expect(link.element().classList.contains("pointer-coarse:min-h-11")).toBe(true);
  });

  it("renders the receipt text but no link for a receipt url that is not http or https", async () => {
    setup();
    await using screen = await renderCard(
      proposal({
        kind: "review-reply",
        source: "group/project!46852",
        state: "succeeded",
        outcome: { status: "succeeded", detail: null, receiptUrl: "javascript:alert(1)" },
      }),
    );
    await expect
      .element(
        screen.getByRole("status").getByText("Posted to group/project!46852", { exact: true }),
      )
      .toBeVisible();
    expect(screen.getByRole("link").query()).toBeNull();
  });

  it("disables Confirm for a non-suggested chip and moves the pick only on keys inside the chip group", async () => {
    setup();
    await using screen = await renderCard(sessionReply());
    const confirm = screen.getByRole("button", { name: "Send answer" });
    const chip = (name: string) => screen.getByRole("button", { name, exact: true });

    await chip("Retry once, then wait").click();
    await expect.element(confirm).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Ask Jarvis for this answer" }))
      .toBeVisible();

    await screen.getByRole("textbox", { name: "Elsewhere" }).click();
    await userEvent.keyboard("2");
    await expect.element(chip("Wait for next start")).toHaveAttribute("aria-pressed", "false");
    await expect.element(chip("Retry once, then wait")).toHaveAttribute("aria-pressed", "true");

    await act(() => (chip("Retry once, then wait").element() as HTMLElement).focus());
    await userEvent.keyboard("2");
    await expect.element(chip("Wait for next start")).toHaveAttribute("aria-pressed", "true");
    await expect.element(chip("Retry once, then wait")).toHaveAttribute("aria-pressed", "false");

    await userEvent.keyboard("1");
    await expect.element(chip("Retry on next foreground")).toHaveAttribute("aria-pressed", "true");
    await expect.element(confirm).toBeEnabled();
    expect(screen.getByRole("button", { name: "Ask Jarvis for this answer" }).query()).toBeNull();
    expect(testState.runAction).not.toHaveBeenCalled();
  });

  it("prefills the composer from Ask Jarvis for this answer and sends nothing", async () => {
    setup();
    await using screen = await renderCard(sessionReply());
    await screen.getByRole("button", { name: "Wait for next start", exact: true }).click();
    await screen.getByRole("button", { name: "Ask Jarvis for this answer" }).click();
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
      'About "Answer for remote config bundle" (example-mobile · remote config bundle):\nAnswer "Wait for next start" instead.',
    );
    expect(testState.runAction).not.toHaveBeenCalled();
  });

  it("prefills the about-line from Tell Jarvis…", async () => {
    setup();
    await using screen = await renderCard(proposal());
    await screen.getByRole("button", { name: "Tell Jarvis…" }).click();
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
      'About "Retry pipeline 4567" (group/app):\n',
    );
    expect(testState.runAction).not.toHaveBeenCalled();
  });

  it("puts the about-line in front of a draft the owner already typed", async () => {
    setup();
    useComposerDraftStore.getState().setPrompt(threadRef, "Half a thought");
    await using screen = await renderCard(proposal());
    await screen.getByRole("button", { name: "Tell Jarvis…" }).click();
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
      'About "Retry pipeline 4567" (group/app):\n\nHalf a thought',
    );
  });

  it("puts the about-line and answer in front of a draft, separated by a blank line", async () => {
    setup();
    useComposerDraftStore.getState().setPrompt(threadRef, "Half a thought");
    await using screen = await renderCard(sessionReply());
    await screen.getByRole("button", { name: "Wait for next start", exact: true }).click();
    await screen.getByRole("button", { name: "Ask Jarvis for this answer" }).click();
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
      'About "Answer for remote config bundle" (example-mobile · remote config bundle):\nAnswer "Wait for next start" instead.\n\nHalf a thought',
    );
  });

  it("sends nothing when Cancel is undone inside the hold and restores the card", async () => {
    setup();
    await using screen = await renderCard(proposal());
    using _timers = fakeTimers();
    await clickWithFakeTimers(screen.getByRole("button", { name: "Cancel" }));
    await expect
      .element(
        screen.getByRole("status").getByText("Let go · Retry pipeline 4567", { exact: true }),
      )
      .toBeVisible();
    const undo = screen.getByRole("button", { name: "Undo" });
    expect(undo.element().classList.contains("pointer-coarse:min-h-11")).toBe(true);
    await clickWithFakeTimers(undo);
    await act(() => vi.advanceTimersByTime(JARVIS_CANCEL_HOLD_MS * 2));
    expect(testState.runAction).not.toHaveBeenCalled();
    expect(screen.getByRole("status").element().textContent).toBe("");
    await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  });

  it("sends the cancel id once, only when the hold runs out", async () => {
    setup();
    await using screen = await renderCard(proposal());
    using _timers = fakeTimers();
    await clickWithFakeTimers(screen.getByRole("button", { name: "Cancel" }));
    await act(() => vi.advanceTimersByTime(JARVIS_CANCEL_HOLD_MS - 1));
    expect(testState.runAction).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTime(1));
    expect(ranActionIds()).toEqual([`cancel:${HASH}`]);
    await act(() => vi.advanceTimersByTime(JARVIS_CANCEL_HOLD_MS * 2));
    expect(ranActionIds()).toEqual([`cancel:${HASH}`]);
    expect(screen.getByRole("button", { name: "Undo" }).query()).toBeNull();
    await expect
      .element(
        screen.getByRole("status").getByText("Let go · Retry pipeline 4567", { exact: true }),
      )
      .toBeVisible();
  });

  it("moves focus to the receipt when the focused card folds", async () => {
    setup();
    await using screen = await renderCard(proposal());
    await screen.getByRole("button", { name: "Cancel" }).click();
    const status = screen.getByRole("status").element();
    expect(status.contains(document.activeElement)).toBe(true);
  });

  it("sends nothing when the card unmounts inside the hold", async () => {
    setup();
    await using screen = await renderCard(proposal());
    using _timers = fakeTimers();
    await clickWithFakeTimers(screen.getByRole("button", { name: "Cancel" }));
    await screen.unmount();
    await act(() => vi.advanceTimersByTime(JARVIS_CANCEL_HOLD_MS * 2));
    expect(testState.runAction).not.toHaveBeenCalled();
  });

  it.each([
    ["leaves proposed", proposal({ state: "executing" })],
    [
      "changes its effect hash",
      proposal({ effectHash: OTHER_HASH, effectText: "glab ci retry 4568" }),
    ],
  ])("drops the hold and sends nothing when the card %s", async (_label, next) => {
    setup();
    await using screen = await renderCard(proposal());
    using _timers = fakeTimers();
    await clickWithFakeTimers(screen.getByRole("button", { name: "Cancel" }));
    await screen.rerender(
      inTimeline(
        <JarvisProposalCard
          card={next}
          environmentId={threadRef.environmentId}
          threadRef={threadRef}
        />,
      ),
    );
    await act(() => vi.advanceTimersByTime(JARVIS_CANCEL_HOLD_MS * 2));
    expect(testState.runAction).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Undo" }).query()).toBeNull();
  });

  it("shows a failed run's message and offers Confirm again", async () => {
    setup();
    testState.runAction.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new PluginCardError({ reason: "jarvis-card-changed" }))),
    );
    await using screen = await renderCard(proposal());
    await screen.getByRole("button", { name: "Retry", exact: true }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("This card changed or was already decided, so nothing ran.");
    await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(screen.getByText("Queued").query()).toBeNull();
  });

  it("keeps both buttons disabled after an unknown outcome until the card's next state arrives", async () => {
    setup();
    testState.runAction.mockResolvedValue(
      AsyncResult.failure(
        Cause.fail(new PluginCardError({ reason: "jarvis-outcome-unknown", detail: "Timed out." })),
      ),
    );
    await using screen = await renderCard(proposal());
    await screen.getByRole("button", { name: "Retry", exact: true }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Jarvis may have run it; the outcome isn't known yet. Timed out.");
    await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    await screen.rerender(
      inTimeline(
        <JarvisProposalCard
          card={proposal({}, "2026-12-01T08:07:00.000Z")}
          environmentId={threadRef.environmentId}
          threadRef={threadRef}
        />,
      ),
    );
    await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it("shows Sending… for an executing card with both buttons disabled", async () => {
    setup();
    await using screen = await renderCard(proposal({ state: "executing" }));
    await expect.element(screen.getByText("Sending…")).toBeVisible();
    expect(screen.getByText("Sending…").element().closest("[role='status']")).not.toBeNull();
    await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });

  it.each([
    ["stale", "Expired · Retry pipeline 4567", "The session moved on."],
    [
      "refused",
      "Jarvis refused · Retry pipeline 4567",
      "The thread has a new note since I proposed this.",
    ],
  ] as const)("folds a %s card to a receipt with Jarvis's detail", async (state, label, detail) => {
    setup();
    await using screen = await renderCard(
      proposal({ state, outcome: { status: state, detail, receiptUrl: null } }),
    );
    const status = screen.getByRole("status");
    await expect.element(status.getByText(`${label} · ${detail}`, { exact: true })).toBeVisible();
    const fold = screen.container.querySelector("[data-jarvis-fold='card']");
    expect(fold?.hasAttribute("inert")).toBe(true);
    expect(fold?.classList.contains("grid-rows-[0fr]")).toBe(true);
  });

  it.each([
    ["failed", "Failed · Retry pipeline 4567", "Exit status 1."],
    ["ambiguous", "Outcome unknown · Retry pipeline 4567", "The request timed out."],
  ] as const)(
    "keeps a %s card expanded with its detail and Tell Jarvis…",
    async (state, label, detail) => {
      setup();
      await using screen = await renderCard(
        proposal({ state, outcome: { status: state, detail, receiptUrl: null } }),
      );
      const status = screen.getByRole("status");
      await expect.element(status.getByText(`${label} · ${detail}`, { exact: true })).toBeVisible();
      const fold = screen.container.querySelector("[data-jarvis-fold='card']");
      expect(fold?.hasAttribute("inert")).toBe(false);
      expect(fold?.classList.contains("grid-rows-[1fr]")).toBe(true);
      expect(screen.getByRole("button", { name: "Retry", exact: true }).query()).toBeNull();
      expect(screen.getByRole("button", { name: "Cancel" }).query()).toBeNull();
      expect(screen.getByRole("group", { name: "Answers" }).query()).toBeNull();
      await screen.getByRole("button", { name: "Tell Jarvis…" }).click();
      expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
        'About "Retry pipeline 4567" (group/app):\n',
      );
    },
  );

  it.each(["failed", "ambiguous"] as const)(
    "renders no decision controls or answer chips for a %s card with options",
    async (state) => {
      setup();
      await using screen = await renderCard(
        sessionReply({ state, outcome: { status: state, detail: "No reply.", receiptUrl: null } }),
      );
      await expect.element(screen.getByRole("button", { name: "Tell Jarvis…" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Send answer" }).query()).toBeNull();
      expect(screen.getByRole("button", { name: "Cancel" }).query()).toBeNull();
      expect(screen.getByRole("button", { name: "Retry on next foreground" }).query()).toBeNull();
      expect(screen.getByRole("button", { name: "Wait for next start" }).query()).toBeNull();
      await expect.element(screen.getByRole("status").getByText(/No reply\./)).toBeVisible();
    },
  );

  it("marks only the selected answer chip beyond data-pressed", async () => {
    setup();
    await using screen = await renderCard(sessionReply());
    const chip = (name: string) => screen.getByRole("button", { name, exact: true }).element();
    const selected = chip("Retry on next foreground");
    const other = chip("Wait for next start");
    expect(selected.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(other.querySelector("svg")).toBeNull();

    await screen.getByRole("button", { name: "Wait for next start", exact: true }).click();
    expect(chip("Wait for next start").querySelector("svg")).not.toBeNull();
    expect(chip("Retry on next foreground").querySelector("svg")).toBeNull();
  });

  it("gives a long answer label the multi-line chip classes", async () => {
    setup();
    const label = "Retry the download after the next foreground event and then wait for a restart";
    await using screen = await renderCard(
      sessionReply({
        options: [
          { label, description: null, suggested: true },
          { label: "Wait", description: null, suggested: false },
        ],
      }),
    );
    const chip = screen.getByRole("button", { name: label, exact: true }).element();
    for (const name of ["whitespace-normal", "max-w-full", "wrap-anywhere"]) {
      expect(chip.classList.contains(name), name).toBe(true);
    }
  });

  it("settles over 150 ms and instantly under reduced motion", async () => {
    setup();
    await using screen = await renderCard(proposal());
    for (const fold of screen.container.querySelectorAll("[data-jarvis-fold]")) {
      expect(fold.classList.contains("duration-150")).toBe(true);
      expect(fold.classList.contains("motion-reduce:transition-none")).toBe(true);
    }
  });

  it("draws only the oldest proposed card's Confirm as the primary button", async () => {
    const older = proposal({ id: "older", proposedAt: "2026-12-01T08:00:00.000Z" });
    const newer = proposal({
      id: "newer",
      proposedAt: "2026-12-01T09:00:00.000Z",
      effectHash: OTHER_HASH,
      title: "Retry pipeline 9999",
    });
    setup([newer, older]);
    await using screen = await render(
      inTimeline(
        <>
          <JarvisProposalCard
            card={newer}
            environmentId={threadRef.environmentId}
            threadRef={threadRef}
          />
          <JarvisProposalCard
            card={older}
            environmentId={threadRef.environmentId}
            threadRef={threadRef}
          />
        </>,
      ),
      { router: false },
    );
    const buttons = screen.getByRole("button", { name: "Retry", exact: true }).elements();
    expect(buttons.map((button) => button.classList.contains("bg-primary"))).toEqual([false, true]);
    expect(buttons.map((button) => button.classList.contains("border-input"))).toEqual([
      true,
      false,
    ]);
  });

  it("renders a card without options or context and arms Confirm", async () => {
    setup();
    await using screen = await renderCard(proposal({ options: [], context: null }));
    expect(screen.getByRole("group", { name: "Answers" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Something else…" }).query()).toBeNull();
    expect(screen.container.querySelectorAll("[data-jarvis-fold='card'] .border-t")).toHaveLength(
      1,
    );
    await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  });
});
