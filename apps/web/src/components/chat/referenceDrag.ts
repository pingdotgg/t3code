// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT license.
import {
  DraggedReference,
  referenceFromUrl,
  referenceTitle,
  referenceLinkKind,
} from "@t3tools/client-runtime/composer-reference";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type RefObject, useEffect, useEffectEvent } from "react";

import { eventDocument, isElementOfAnyWindow } from "~/lib/ownerWindow";

import { COMPOSER_MENTION_DRAG_TYPE } from "./composerMentionDrag";
import {
  type DragKind,
  endThreadContextDrag,
  findThreadContextDropTarget,
  pointerDragLocation,
  registerDragView,
  overThreadContextTarget,
  showThreadContextDragGhost,
  type ThreadContextDragLabel,
} from "./threadContextDrag";

export type { DraggedReference };

const REFERENCE_DRAG_TYPE = "application/x-t3code-reference";
const REFERENCE_ATTRIBUTE = "data-drag-reference";
const REFERENCE_DROP_EVENT = "t3-reference-drop";

const ReferenceJson = Schema.fromJsonString(DraggedReference);
const decodeReference = Schema.decodeUnknownOption(ReferenceJson);
const encodeReference = Schema.encodeSync(ReferenceJson);

/** Spread on whatever shows a reference, so dragging it into a chat adds it to the message. */
export function referenceDragProps(reference: DraggedReference) {
  return { draggable: true, [REFERENCE_ATTRIBUTE]: encodeReference(reference) } as const;
}

function referenceOfElement(element: Element): DraggedReference | null {
  const written = element.getAttribute(REFERENCE_ATTRIBUTE);
  if (written !== null) return Option.getOrNull(decodeReference(written));
  const href = element.getAttribute("href");
  return href === null ? null : referenceFromUrl(href, element.textContent.trim());
}

function dragKind(reference: DraggedReference): DragKind {
  switch (reference.type) {
    case "thread":
    case "pull-request":
      return reference.type;
    case "link":
      return referenceLinkKind(reference.url);
    case "file":
    case "mention":
      return "file";
  }
}

const dragLabel = (reference: DraggedReference): ThreadContextDragLabel => ({
  title: referenceTitle(reference),
  count: 1,
  reference: true,
  kind: dragKind(reference),
});

// A drag can only be read when it starts and when it drops, so what it shows on the way is kept.
let nativeDragLabel: ThreadContextDragLabel | null = null;

const EMPTY_IMAGE = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

const carriesReference = (transfer: DataTransfer) =>
  transfer.types.includes(REFERENCE_DRAG_TYPE) ||
  transfer.types.includes(COMPOSER_MENTION_DRAG_TYPE);

function readReference(transfer: DataTransfer): DraggedReference | null {
  const written = transfer.getData(REFERENCE_DRAG_TYPE);
  if (written) return Option.getOrNull(decodeReference(written));
  const mention = transfer.getData(COMPOSER_MENTION_DRAG_TYPE);
  return mention ? { type: "mention", text: mention } : null;
}

/** Hands `reference` to the composer that `element` sits in or around. */
export function dropReference(element: Element, reference: DraggedReference): boolean {
  const { target } = findThreadContextDropTarget(element);
  target?.dispatchEvent(new CustomEvent(REFERENCE_DROP_EVENT, { detail: reference }));
  return target !== null;
}

/**
 * One drag for everything a message can refer to, in this window or a thread pop-out: a chat, a
 * subagent, a pull request, an issue or a file. Dropping it anywhere on a chat adds it there.
 */
export function startReferenceDrag(view: Document): () => void {
  const unregister = registerDragView(view);
  view.addEventListener("pointerdown", clearDraggedFile, true);
  view.addEventListener("pointermove", clearDraggedFile, true);
  let dragging = false;
  // The app draws the chip itself, so every drag looks the same; the browser's own picture is empty.
  const emptyImage = view.createElement("img");
  emptyImage.src = EMPTY_IMAGE;
  const end = () => {
    if (!dragging) return;
    dragging = false;
    endThreadContextDrag();
  };
  const onDragStart = (event: DragEvent) => {
    end();
    nativeDragLabel = null;
    if (event.defaultPrevented || !event.dataTransfer || !isElementOfAnyWindow(event.target)) {
      return;
    }
    const mention = event.dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE);
    if (mention) {
      nativeDragLabel = dragLabel({ type: "mention", text: mention });
      event.dataTransfer.setDragImage(emptyImage, 0, 0);
      return;
    }
    const element = event.target.closest(`[${REFERENCE_ATTRIBUTE}], a[href]`);
    const reference = element === null ? null : referenceOfElement(element);
    if (reference === null) return;
    event.dataTransfer.setData(REFERENCE_DRAG_TYPE, encodeReference(reference));
    if (!event.dataTransfer.types.includes("text/uri-list")) {
      event.dataTransfer.setData("text/plain", referenceTitle(reference));
    }
    nativeDragLabel = dragLabel(reference);
    event.dataTransfer.setDragImage(emptyImage, 0, 0);
  };
  const onDragOver = (event: DragEvent) => {
    const { dataTransfer } = event;
    if (dataTransfer === null || !isElementOfAnyWindow(event.target)) return;
    if (!carriesReference(dataTransfer)) return;
    dragging = true;
    const found = findThreadContextDropTarget(event.target);
    overThreadContextTarget(
      found,
      nativeDragLabel && { ...nativeDragLabel, x: event.clientX, y: event.clientY, view },
    );
    if (found.target === null) return;
    // The composer's editor and the chat's file drop would each take it too.
    event.preventDefault();
    event.stopPropagation();
    // The file tree only allows a move.
    dataTransfer.dropEffect = dataTransfer.effectAllowed === "move" ? "move" : "copy";
  };
  const onDragLeave = (event: DragEvent) => {
    if (event.relatedTarget === null) end();
  };
  const onEnd = () => {
    end();
    nativeDragLabel = null;
  };
  const onDrop = (event: DragEvent) => {
    onEnd();
    const { dataTransfer } = event;
    if (dataTransfer === null || !isElementOfAnyWindow(event.target)) return;
    const internal = carriesReference(dataTransfer);
    if (
      !internal &&
      (dataTransfer.types.includes("Files") || !dataTransfer.types.includes("text/uri-list"))
    )
      return;
    const reference = internal
      ? readReference(dataTransfer)
      : referenceFromUrl(dataTransfer.getData("text/uri-list").trim(), "");
    if (!internal && reference === null) return;
    if (findThreadContextDropTarget(event.target).target === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (reference !== null) dropReference(event.target, reference);
  };
  view.addEventListener("dragstart", onDragStart);
  view.addEventListener("dragover", onDragOver, true);
  view.addEventListener("dragleave", onDragLeave, true);
  view.addEventListener("drop", onDrop, true);
  view.addEventListener("dragend", onEnd, true);
  return () => {
    unregister();
    view.removeEventListener("pointerdown", clearDraggedFile, true);
    view.removeEventListener("pointermove", clearDraggedFile, true);
    end();
    view.removeEventListener("dragstart", onDragStart);
    view.removeEventListener("dragover", onDragOver, true);
    view.removeEventListener("dragleave", onDragLeave, true);
    view.removeEventListener("drop", onDrop, true);
    view.removeEventListener("dragend", onEnd, true);
  };
}

/**
 * The same drop for a control the pointer already drags, such as a panel tab. Call it when the drag
 * starts; the function it returns ends it and says whether a chat took the reference. One that is
 * not `droppable` only shows what is dragged.
 */
export function followPointerReferenceDrag(
  event: Event,
  reference: DraggedReference,
  droppable = true,
): (cancelled: boolean) => boolean {
  const view = eventDocument(event);
  const label = { ...dragLabel(reference), view };
  // Inside its strip the tab itself follows the pointer.
  const strip = isElementOfAnyWindow(event.target)
    ? event.target.closest("[data-right-panel-tab-list]")
    : null;
  let point: { x: number; y: number } | null = null;
  const onMove = (move: PointerEvent) => {
    point = { x: move.clientX, y: move.clientY };
    const { over, ...location } = pointerDragLocation(point, view);
    const place = findThreadContextDropTarget(over);
    if (droppable && place.target !== null) {
      overThreadContextTarget(place, { ...label, ...location });
    } else if (strip === null || !strip.contains(over)) {
      showThreadContextDragGhost(location, { ...label, view: location.view });
    } else {
      endThreadContextDrag();
    }
  };
  view.addEventListener("pointermove", onMove, true);
  return (cancelled) => {
    view.removeEventListener("pointermove", onMove, true);
    endThreadContextDrag();
    const over = point === null ? null : pointerDragLocation(point, view).over;
    return droppable && !cancelled && over !== null && dropReference(over, reference);
  };
}

/**
 * Carries a file as the app's chip while the pointer is in the window, and calls `onLeave` where it
 * goes out, from where the desktop app drags the real file.
 */
export function followPointerFileDrag(
  event: Event,
  reference: Extract<DraggedReference, { type: "file" }>,
  droppable: boolean,
  onLeave: () => void,
) {
  const view = eventDocument(event);
  const drag = followPointerReferenceDrag(event, reference, droppable);
  const listening = new AbortController();
  const options = { capture: true, signal: listening.signal };
  const end = (cancelled: boolean) => {
    listening.abort();
    drag(cancelled);
  };
  const onMove = (move: PointerEvent) => {
    const { innerWidth, innerHeight } = view.defaultView ?? window;
    const { clientX: x, clientY: y } = move;
    if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) return;
    end(true);
    onLeave();
  };
  const onUp = () => {
    end(false);
    // The press ends on what it started on, or around it, which is not a click.
    const stopClick = (click: MouseEvent) => {
      click.preventDefault();
      click.stopPropagation();
    };
    view.addEventListener("click", stopClick, { capture: true, once: true });
    window.setTimeout(() => view.removeEventListener("click", stopClick, true));
  };
  const onKey = (key: KeyboardEvent) => {
    if (key.key !== "Escape") return;
    key.preventDefault();
    key.stopPropagation();
    end(true);
  };
  // Chromium can start a selection inside a file link on mousedown, before dragstart.
  const selection = view.getSelection();
  if (
    isElementOfAnyWindow(event.target) &&
    selection &&
    event.target.contains(selection.anchorNode)
  ) {
    selection.removeAllRanges();
  }
  view.addEventListener("selectstart", (start) => start.preventDefault(), options);
  view.addEventListener("pointermove", onMove, options);
  view.addEventListener("pointerup", onUp, options);
  view.addEventListener("pointercancel", () => end(true), options);
  view.addEventListener("keydown", onKey, options);
}

export function useReferenceDrop(
  targetRef: RefObject<EventTarget | null>,
  onDrop: (reference: DraggedReference) => void,
) {
  const handleDrop = useEffectEvent(onDrop);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the composer to references dropped on its chat
  useEffect(() => {
    const target = targetRef.current;
    if (!target) return;
    const listener = (event: Event) => handleDrop((event as CustomEvent<DraggedReference>).detail);
    target.addEventListener(REFERENCE_DROP_EVENT, listener);
    return () => target.removeEventListener(REFERENCE_DROP_EVENT, listener);
  }, [targetRef]);
}

// A file dragged out of the window becomes the real one, so a drop back into the app arrives as any
// other file would. Remembering what left lets that drop be the reference it started as.
let fileInFlight: Extract<DraggedReference, { type: "file" }> | null = null;

export function rememberDraggedFile(environmentId: EnvironmentId, path: string) {
  const file = { type: "file", environmentId, path } as const;
  fileInFlight = file;
  return () => {
    if (fileInFlight === file) fileInFlight = null;
  };
}

function clearDraggedFile(event: PointerEvent) {
  if (fileInFlight && (event.type === "pointerdown" || event.buttons === 0)) fileInFlight = null;
}

/** The app's own file these dropped files are, or null when they come from outside. */
export function takeDraggedFile(files: ReadonlyArray<{ readonly name: string }>) {
  const reference = fileInFlight;
  fileInFlight = null;
  return reference !== null && files.length === 1 && referenceTitle(reference) === files[0]!.name
    ? reference
    : null;
}
