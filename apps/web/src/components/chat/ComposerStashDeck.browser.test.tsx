import { expect, it, vi } from "vite-plus/test";

import "../../index.css";
import { act, fakeTimers, render } from "../../../test/render";
import type { PromptStashEntry } from "../../promptStashStore";
import { ComposerStashDeck } from "./ComposerStashDeck";
import { ComposerSurface, composerMainSurfaceClassName } from "./ComposerSurface";
import {
  FRONT_COMPOSER_Z_INDEX,
  STASH_CARD_HOVER_INTENT_MS,
  STASH_CARD_LEAVE_GRACE_MS,
  STASH_CARD_PULL_PX,
} from "./composerStashDeck.logic";

const ONE_PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function makeCard(id: string, prompt: string, withImage = false): PromptStashEntry {
  return {
    id,
    createdAt: "2026-12-20T00:00:00.000Z",
    prompt,
    attachments: withImage
      ? [
          {
            id: `${id}-img`,
            name: `${id}.png`,
            mimeType: "image/png",
            sizeBytes: 68,
            dataUrl: ONE_PIXEL_PNG,
          },
        ]
      : [],
    droppedImageNames: [],
  };
}

function readZIndex(element: Element | null): number {
  if (!element) return Number.NaN;
  return Number.parseInt(window.getComputedStyle(element).zIndex, 10);
}

it("keeps strictly monotonic z-index while pulling hovered card and cards behind it up after hover-intent delay", async () => {
  const entries = [
    makeCard("card-1", "First stashed prompt\nSecond line of card 1\nThird line of card 1"),
    makeCard("card-2", "Second stashed prompt\nLine 2 preview\nLine 3 preview", true),
    makeCard("card-3", "Third stashed prompt\nBackmost card details"),
  ];
  const onSelectCard = vi.fn();
  const onSendCard = vi.fn();
  const onDeleteCard = vi.fn();
  const onToggleOverflowMenu = vi.fn();

  await using screen = await render(
    <div className="mx-auto w-[480px] pt-40">
      <ComposerSurface.Shell>
        <ComposerSurface.Host>
          <div className="relative">
            <ComposerStashDeck
              entries={entries}
              canSend
              overflowMenuOpen={false}
              onSelectCard={onSelectCard}
              onSendCard={onSendCard}
              onDeleteCard={onDeleteCard}
              onToggleOverflowMenu={onToggleOverflowMenu}
            />
            <div
              data-chat-composer-main-surface="true"
              className={composerMainSurfaceClassName("h-24")}
            >
              Front composer
            </div>
          </div>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>,
  );

  using _timers = fakeTimers();

  const front = screen.container.querySelector('[data-chat-composer-main-surface="true"]');
  const card1 = screen.container.querySelector('[data-composer-stash-card="card-1"]')!;
  const card2 = screen.container.querySelector('[data-composer-stash-card="card-2"]')!;
  const card3 = screen.container.querySelector('[data-composer-stash-card="card-3"]')!;

  const assertStrictZOrder = () => {
    const zFront = readZIndex(front);
    const z1 = readZIndex(card1);
    const z2 = readZIndex(card2);
    const z3 = readZIndex(card3);
    expect(zFront).toBe(FRONT_COMPOSER_Z_INDEX);
    expect(zFront).toBeGreaterThan(z1);
    expect(z1).toBeGreaterThan(z2);
    expect(z2).toBeGreaterThan(z3);
  };

  assertStrictZOrder();

  const hoverCard = (card: Element) => {
    card.dispatchEvent(
      new PointerEvent("pointerover", {
        pointerType: "mouse",
        bubbles: true,
        relatedTarget: document.body,
      }),
    );
  };
  const leaveCard = (card: Element) => {
    card.dispatchEvent(
      new PointerEvent("pointerout", {
        pointerType: "mouse",
        bubbles: true,
        relatedTarget: document.body,
      }),
    );
  };

  // Brief pass-through under hover-intent threshold must not lift card #2.
  await act(() => {
    hoverCard(card2);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(STASH_CARD_HOVER_INTENT_MS - 30);
  });
  expect(card2.getAttribute("data-stash-card-elevated")).toBe("false");
  await act(() => {
    leaveCard(card2);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(STASH_CARD_HOVER_INTENT_MS + STASH_CARD_LEAVE_GRACE_MS);
  });
  expect(card2.getAttribute("data-stash-card-elevated")).toBe("false");

  // Sustained hover on card #2 lifts #2 and #3 while #1 stays anchored and z-order stays monotonic.
  await act(() => {
    hoverCard(card2);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(STASH_CARD_HOVER_INTENT_MS);
  });

  expect(card1.getAttribute("data-stash-card-elevated")).toBe("false");
  expect(card2.getAttribute("data-stash-card-elevated")).toBe("true");
  expect(card2.getAttribute("data-stash-card-active")).toBe("true");
  expect(card3.getAttribute("data-stash-card-elevated")).toBe("true");
  expect(card3.getAttribute("data-stash-card-active")).toBe("false");
  expect((card2 as HTMLElement).style.transform).toBe(
    `translate3d(0px, -${STASH_CARD_PULL_PX}px, 0px)`,
  );
  expect((card3 as HTMLElement).style.transform).toBe(
    `translate3d(0px, -${STASH_CARD_PULL_PX}px, 0px)`,
  );
  expect((card1 as HTMLElement).style.transform).toBe("translate3d(0px, 0px, 0px)");
  assertStrictZOrder();

  // Thumbnail and action buttons are revealed on the active card; clicking send/delete does not trigger select.
  expect(card2.querySelector('[data-stash-card-attachments="true"] img')).not.toBeNull();
  const sendButton = card2.querySelector<HTMLButtonElement>('[data-stash-card-send="card-2"]')!;
  const deleteButton = card2.querySelector<HTMLButtonElement>('[data-stash-card-delete="card-2"]')!;
  expect(sendButton).not.toBeNull();
  expect(deleteButton).not.toBeNull();

  await act(() => {
    sendButton.click();
  });
  expect(onSendCard).toHaveBeenCalledTimes(1);
  expect(onSendCard).toHaveBeenCalledWith(entries[1]);
  expect(onSelectCard).not.toHaveBeenCalled();

  // Re-hover card #3 and test delete action does not trigger select, while keeping strict z-order.
  await act(() => {
    hoverCard(card3);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(STASH_CARD_HOVER_INTENT_MS);
  });
  assertStrictZOrder();
  expect(card1.getAttribute("data-stash-card-elevated")).toBe("false");
  expect(card2.getAttribute("data-stash-card-elevated")).toBe("false");
  expect(card3.getAttribute("data-stash-card-elevated")).toBe("true");

  const card3Delete = card3.querySelector<HTMLButtonElement>('[data-stash-card-delete="card-3"]')!;
  await act(() => {
    card3Delete.click();
  });
  expect(onDeleteCard).toHaveBeenCalledTimes(1);
  expect(onDeleteCard).toHaveBeenCalledWith(entries[2]);
  expect(onSelectCard).not.toHaveBeenCalled();

  // Clicking the card body itself selects that card to edit in the front composer.
  const card1Select = card1.querySelector<HTMLButtonElement>('[data-stash-card-select="card-1"]')!;
  await act(() => {
    card1Select.click();
  });
  expect(onSelectCard).toHaveBeenCalledTimes(1);
  expect(onSelectCard).toHaveBeenCalledWith(entries[0]);
});

it("caps directly visible back-row cards at 3 and opens overflow menu via the +N pill", async () => {
  const entries = [
    makeCard("card-1", "Card 1"),
    makeCard("card-2", "Card 2"),
    makeCard("card-3", "Card 3"),
    makeCard("card-4", "Card 4"),
    makeCard("card-5", "Card 5"),
  ];
  const onToggleOverflowMenu = vi.fn();

  await using screen = await render(
    <ComposerStashDeck
      entries={entries}
      canSend
      overflowMenuOpen={false}
      onSelectCard={vi.fn()}
      onSendCard={vi.fn()}
      onDeleteCard={vi.fn()}
      onToggleOverflowMenu={onToggleOverflowMenu}
    />,
  );

  const visibleCards = screen.container.querySelectorAll("[data-composer-stash-card]");
  expect(visibleCards).toHaveLength(3);
  const overflowButton = screen.container.querySelector<HTMLButtonElement>(
    '[data-composer-stash-overflow="true"]',
  );
  expect(overflowButton).not.toBeNull();
  expect(overflowButton?.textContent).toContain("+2");

  await act(() => {
    overflowButton!.click();
  });
  expect(onToggleOverflowMenu).toHaveBeenCalledTimes(1);
});
