import { ipcRenderer } from "electron";

import { TANDEM_WINDOW_CHANNEL } from "./ipc/channels.ts";
import type {
  TandemCardFace,
  TandemWindowMessage,
  TandemWindowUpdate,
} from "./tandem/TandemWindowMessages.ts";

type Update<View extends TandemWindowUpdate["view"]> = Extract<
  TandemWindowUpdate,
  { readonly view: View }
>;

const DRAG_THRESHOLD = 3;

const send = (message: TandemWindowMessage) => ipcRenderer.send(TANDEM_WINDOW_CHANNEL, message);
const find = <E extends HTMLElement>(selector: string) => document.querySelector<E>(selector)!;
const label = (element: HTMLElement, text: string) => {
  element.title = text;
  element.setAttribute("aria-label", text);
};
const onEscape = (close: () => void) =>
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") close();
  });

function pillView() {
  const pill = find("#pill");
  const stop = find("#pill .stop");
  const mic = find("#pill .mic");
  const mark = find("#pill .mark");
  let pressed: { readonly x: number; readonly y: number } | undefined;
  let dragging = false;
  pill.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || (event.target as Element).closest("button")) return;
    pressed = { x: event.screenX, y: event.screenY };
    // Where it was pressed, as a quick drag is far from there by its first move.
    send({ type: "drag", phase: "press" });
    pill.setPointerCapture(event.pointerId);
  });
  pill.addEventListener("pointermove", (event) => {
    if (pressed === undefined) return;
    if (!dragging) {
      const moved = Math.hypot(event.screenX - pressed.x, event.screenY - pressed.y);
      if (moved < DRAG_THRESHOLD) return;
      dragging = true;
    }
    send({ type: "drag", phase: "move" });
  });
  const release = (event: PointerEvent) => {
    if (pressed === undefined) return;
    pressed = undefined;
    if (dragging) send({ type: "drag", phase: "end" });
    else if (event.type === "pointerup") send({ type: "open" });
    dragging = false;
  };
  pill.addEventListener("pointerup", release);
  pill.addEventListener("pointercancel", release);
  stop.addEventListener("click", () => send({ type: "stop" }));
  mic.addEventListener("click", () => send({ type: "mic" }));

  return (update: Update<"pill">) => {
    pill.classList.toggle("dimmed", update.dimmed);
    pill.classList.toggle("asking", update.asking);
    mark.classList.toggle("hearing", update.hearing);
    mark.classList.toggle("on-call", update.onCall);
    const logo = document.querySelector("#pill .logo")!;
    logo.toggleAttribute("hidden", update.mark !== "logo" && update.mark !== "faded-logo");
    logo.classList.toggle("faded", update.mark === "faded-logo");
    find("#pill .moon").hidden = update.mark !== "moon";
    stop.hidden = update.mark !== "stop";
    find("#pill .words").textContent = update.words;
    mic.classList.toggle("open", update.mic === "open");
    document.querySelector("#pill .slash")!.toggleAttribute("hidden", update.mic !== "crossed");
    label(stop, update.stopLabel);
    label(mic, update.micLabel);
  };
}

function composerView() {
  const field = find<HTMLTextAreaElement>("#composer textarea");
  const button = find("#composer .send");
  const fit = () => {
    field.style.height = "0";
    const height = Math.min(field.scrollHeight, 98);
    field.style.height = `${height}px`;
    send({ type: "height", height });
  };
  const submit = () => {
    const text = field.value.trim();
    if (text !== "") send({ type: "submit", text });
  };
  field.addEventListener("input", fit);
  field.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    submit();
  });
  button.addEventListener("click", submit);
  onEscape(() => send({ type: "close" }));
  // The second click of a double click on the pill lands here; the main process knows when the first was.
  document.addEventListener("pointerdown", () => send({ type: "reset" }));
  window.addEventListener("focus", () => field.focus());
  window.addEventListener("blur", () => {
    if (field.value.trim() === "") send({ type: "left" });
  });

  return (update: Update<"composer">) => {
    field.placeholder = update.placeholder;
    field.setAttribute("aria-label", update.placeholder);
    label(button, update.sendLabel);
    field.value = "";
    fit();
    field.focus();
  };
}

function cardsView() {
  const cards = find("#cards");
  const close = find("#close-card");
  /** On screen, by card. */
  const placed = new Map<string, { readonly rev: number; readonly element: HTMLElement }>();
  /** Measured and waiting for a place. */
  const waiting = new Map<string, { readonly rev: number; readonly element: HTMLElement }>();
  close.addEventListener("click", () => send({ type: "close" }));

  const draw = (card: TandemCardFace) => {
    const element = document.createElement("div");
    element.className = `card panel ${card.kind}`;
    element.classList.toggle("asking", card.asking);
    for (const line of card.lines) {
      const text = document.createElement("div");
      text.className = line.look;
      text.textContent = line.text;
      element.append(text);
    }
    cards.append(element);
    return element;
  };

  return {
    show: (update: Update<"cards">) => {
      const wanted = new Set(update.cards.map(({ id }) => id));
      for (const drawn of [placed, waiting]) {
        for (const [id, { element }] of drawn) {
          if (wanted.has(id)) continue;
          element.remove();
          drawn.delete(id);
        }
      }
      for (const card of update.cards) {
        if (placed.get(card.id)?.rev === card.rev || waiting.get(card.id)?.rev === card.rev) {
          continue;
        }
        waiting.get(card.id)?.element.remove();
        const element = draw(card);
        waiting.set(card.id, { rev: card.rev, element });
        const { width, height } = element.getBoundingClientRect();
        send({
          type: "measured",
          id: card.id,
          rev: card.rev,
          width: Math.ceil(width),
          height: Math.ceil(height),
        });
      }
    },
    place: (update: Update<"places">) => {
      for (const { id, rev, x, y } of update.places) {
        const next = waiting.get(id);
        if (next?.rev === rev) {
          placed.get(id)?.element.remove();
          placed.set(id, next);
          waiting.delete(id);
          next.element.classList.add("placed");
          // The first frame draws it; by the second it has been on screen.
          requestAnimationFrame(() =>
            requestAnimationFrame(() => send({ type: "shown", id, rev })),
          );
        }
        const element = placed.get(id)?.element;
        if (element !== undefined) element.style.transform = `translate(${x}px, ${y}px)`;
      }
      close.hidden = update.close === null;
      label(close, update.closeLabel);
      if (update.close !== null) {
        close.style.transform = `translate(${update.close.x}px, ${update.close.y}px)`;
        cards.append(close);
      }
    },
  };
}

function readerView() {
  const copy = find("#reader .copy");
  const dismiss = find("#reader .dismiss");
  const article = find("#reader article");
  const text = find("#reader p");
  copy.addEventListener("click", () => send({ type: "copy" }));
  dismiss.addEventListener("click", () => send({ type: "close" }));
  onEscape(() => send({ type: "close" }));

  return (update: Update<"reader">) => {
    find("#reader h1").textContent = update.title;
    text.textContent = update.text;
    article.scrollTop = 0;
    label(copy, update.copyLabel);
    label(dismiss, update.closeLabel);
    send({ type: "height", height: Math.ceil(text.getBoundingClientRect().height) });
  };
}

window.addEventListener("DOMContentLoaded", () => {
  const view = document.body.dataset["view"];
  find(`#${view}`).hidden = false;
  const pill = view === "pill" ? pillView() : undefined;
  const composer = view === "composer" ? composerView() : undefined;
  const cards = view === "cards" ? cardsView() : undefined;
  const reader = view === "reader" ? readerView() : undefined;
  ipcRenderer.on(TANDEM_WINDOW_CHANNEL, (_event, update: TandemWindowUpdate) => {
    switch (update.view) {
      case "pill":
        return pill?.(update);
      case "composer":
        return composer?.(update);
      case "cards":
        return cards?.show(update);
      case "places":
        return cards?.place(update);
      case "reader":
        return reader?.(update);
    }
  });
});
