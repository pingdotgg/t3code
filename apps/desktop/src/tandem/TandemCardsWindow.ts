// oxlint-disable effecttsgo/global-timers -- Follows the pointer only while a card is on screen.
import {
  moveTandemCardAside,
  type PlacedTandemCard,
  placeTandemCards,
  type Rect,
  rectContains,
  tandemCardUnderPointer,
} from "@t3tools/client-runtime/tandem-card-placement";
import type { TandemCard } from "@t3tools/contracts/tandemSession";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import type { TandemCardFace, TandemWindowMessage } from "./TandemWindowMessages.ts";
import { type CreateTandemWindow, TandemWindow } from "./TandemWindow.ts";

const FOLLOW_MS = 100;
const CLOSE_SIZE = 22;
/** Room for a card's shadow and its close button. */
const CARD_EDGE = 14;

const headingOf = ({ action, to }: NonNullable<TandemCard["approval"]>) => {
  switch (action) {
    case "send":
      return m(msg`Send to ${{ to }}`);
    case "delete":
      return m(msg`Delete · ${{ to }}`);
    case "buy":
      return m(msg`Buy · ${{ to }}`);
    case "change-access":
      return m(msg`Change access · ${{ to }}`);
  }
};

const faceOf = (card: TandemCard, rev: number): TandemCardFace => ({
  id: card.id,
  rev,
  kind: card.kind,
  asking: card.approval !== undefined,
  lines:
    card.approval === undefined
      ? [{ text: card.text, look: "body" }]
      : [
          { text: headingOf(card.approval), look: "heading" as const },
          { text: card.approval.what, look: "body" as const },
          { text: card.text, look: "note" as const },
        ].filter(({ text }) => text !== ""),
});

/** On the top right corner of its card. */
const closeButtonOf = (card: Rect): Rect => ({
  x: card.x + card.width - CLOSE_SIZE + 7,
  y: card.y - 7,
  width: CLOSE_SIZE,
  height: CLOSE_SIZE,
});

/**
 * Every card near the cursor, in one window over the free area of the display the user is on. Clicks
 * go through it, except on the close button.
 */
export class TandemCardsWindow {
  private page: TandemWindow | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly create: CreateTandemWindow;
  private readonly preload: string;
  /** The pill and the reader, which cards keep clear of. */
  private readonly avoiding: () => ReadonlyArray<Rect>;
  private readonly onShown: (card: TandemCard) => void;
  private readonly cards = new Map<string, { readonly card: TandemCard; readonly rev: number }>();
  private placed: ReadonlyArray<PlacedTandemCard> = [];
  private displayId: number | undefined;
  private closing: string | null = null;
  private following: ReturnType<typeof setInterval> | undefined;
  private rev = 0;
  /** The agent has the pointer, so where it goes says nothing about the user. */
  private pointerIsAgents = false;
  private takesMouse = false;

  constructor(
    platform: NodeJS.Platform,
    create: CreateTandemWindow,
    preload: string,
    avoiding: () => ReadonlyArray<Rect>,
    onShown: (card: TandemCard) => void,
  ) {
    this.platform = platform;
    this.create = create;
    this.preload = preload;
    this.avoiding = avoiding;
    this.onShown = onShown;
    this.page = this.open();
  }

  private open() {
    const page = new TandemWindow(
      this.create,
      this.preload,
      "cards",
      false,
      (message) => this.onMessage(message),
      () => {
        this.page = undefined;
        this.closing = null;
        this.stopFollowing();
      },
    );
    page.window.setIgnoreMouseEvents(true);
    this.takesMouse = false;
    return page;
  }

  passThrough(on: boolean) {
    this.pointerIsAgents = on;
    if (on) this.takeMouse(false);
  }

  /** The window covers the screen, so while it takes the mouse there is only as much of it as shows. */
  private takeMouse(on: boolean) {
    if (this.page === undefined || on === this.takesMouse) return;
    this.takesMouse = on;
    const { window } = this.page;
    window.setIgnoreMouseEvents(!on);
    if (this.platform !== "win32") return;
    const origin = window.getBounds();
    const cards = on ? this.placed.flatMap(({ rect }) => (rect === null ? [] : [rect])) : [];
    window.setShape(
      cards.map(({ x, y, width, height }) => ({
        x: Math.floor(x - origin.x - CARD_EDGE),
        y: Math.floor(y - origin.y - CARD_EDGE),
        width: Math.ceil(width + CARD_EDGE * 2),
        height: Math.ceil(height + CARD_EDGE * 2),
      })),
    );
  }

  show(card: TandemCard) {
    this.cards.set(card.id, { card, rev: ++this.rev });
    this.draw();
  }

  clear(id: string) {
    if (!this.cards.delete(id)) return;
    this.placed = this.placed.filter((card) => card.id !== id);
    if (this.closing === id) this.closing = null;
    this.draw();
    this.settle();
  }

  clearAll() {
    for (const id of this.cards.keys()) this.clear(id);
  }

  destroy() {
    this.stopFollowing();
    this.page?.destroy();
  }

  private stopFollowing() {
    clearInterval(this.following);
    this.following = undefined;
  }

  /** Finds a place for every card without one that still fits the display the user is on. */
  settle() {
    if (this.page === undefined) return;
    if (this.placed.length === 0) {
      this.stopFollowing();
      return this.page.hide();
    }
    const cursor = Electron.screen.getCursorScreenPoint();
    const display = Electron.screen.getDisplayNearestPoint(cursor);
    const room = display.workArea;
    this.displayId = display.id;
    this.placed = placeTandemCards(this.placed, { cursor, room, avoiding: this.avoiding() });
    this.page.move(room);
    this.page.show();
    this.following ??= setInterval(() => this.follow(), FOLLOW_MS);
    this.sendPlaces(this.page);
  }

  private draw() {
    if (this.cards.size > 0) this.page ??= this.open();
    this.page?.send({
      view: "cards",
      cards: [...this.cards.values()].map(({ card, rev }) => faceOf(card, rev)),
    });
  }

  private sendPlaces(page: TandemWindow) {
    const origin = page.window.getBounds();
    const closing = this.placed.find(({ id }) => id === this.closing)?.rect ?? null;
    const button = closing === null ? null : closeButtonOf(closing);
    page.send({
      view: "places",
      closeLabel: m(msg("Close")),
      places: this.placed.flatMap(({ id, rect }) => {
        const card = this.cards.get(id);
        return rect === null || card === undefined
          ? []
          : [{ id, rev: card.rev, x: rect.x - origin.x, y: rect.y - origin.y }];
      }),
      close: button === null ? null : { x: button.x - origin.x, y: button.y - origin.y },
    });
  }

  private follow() {
    if (this.page === undefined) return;
    const cursor = Electron.screen.getCursorScreenPoint();
    if (Electron.screen.getDisplayNearestPoint(cursor).id !== this.displayId) return this.settle();
    const closing = this.placed.find(({ id }) => id === this.closing)?.rect ?? null;
    const onButton =
      !this.pointerIsAgents && closing !== null && rectContains(closeButtonOf(closing), cursor);
    this.takeMouse(onButton);
    if (onButton) return;
    const under = this.pointerIsAgents ? null : tandemCardUnderPointer(this.placed, cursor);
    if (under?.todo === "move") {
      this.placed = moveTandemCardAside(this.placed, under.id);
      return this.settle();
    }
    const offered =
      under !== null && this.cards.get(under.id)?.card.approval === undefined ? under.id : null;
    if (offered === this.closing) return;
    this.closing = offered;
    this.sendPlaces(this.page);
  }

  private onMessage(message: TandemWindowMessage) {
    if (message.type === "close") {
      if (this.closing !== null) this.clear(this.closing);
      this.takeMouse(false);
      return;
    }
    if (message.type !== "measured" && message.type !== "shown") return;
    const known = this.cards.get(message.id);
    if (known?.rev !== message.rev) return;
    if (message.type === "shown") return this.onShown(known.card);
    const size = { width: message.width, height: message.height };
    this.placed = this.placed.some(({ id }) => id === message.id)
      ? this.placed.map((card) => (card.id === message.id ? { ...card, size } : card))
      : [...this.placed, { id: message.id, size, rect: null, movedAside: false }];
    this.settle();
  }
}
