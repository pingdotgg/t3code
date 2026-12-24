import { textDirection } from "@t3tools/shared/textDirection";
import * as Effect from "effect/Effect";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import { MessagesSquare } from "lucide";

import { LucideIcon } from "../../ui/index.ts";

const IMAGE_SELECTOR = "[data-group-drag-image]";
const MEMBER_SELECTOR = "[data-outline-member]";

/** The member rows listed under a heading, which a drag of the heading carries. */
const membersOf = (heading: HTMLElement) => {
  const members: Array<HTMLElement> = [];
  for (
    let row = heading.nextElementSibling;
    row instanceof HTMLElement && row.matches(MEMBER_SELECTOR);
    row = row.nextElementSibling
  ) {
    members.push(row);
  }
  return members;
};

/**
 * apps/web's ThreadContextDragGhost for a dragged group heading: the group's name and how many
 * more threads come with it. Kept hidden in the row; `GroupDragImage` draws it for the drag.
 */
export const groupDragImage = <M>(h: Html.H<M>, title: string, count: number) =>
  h.div
    .attr("data-group-drag-image", "")
    .attr("aria-hidden", "true")
    .attr("hidden", "")
    // The padding is the gap apps/web leaves between the pointer and the ghost.
    .class("pointer-events-none fixed -top-[1000px] -left-[1000px] ps-3 pt-3")
    .children(
      h.div
        .class(
          "flex max-w-72 items-center gap-2 rounded-lg border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-lg",
        )
        .children(
          LucideIcon(h, MessagesSquare, { size: 16 }).attr(
            "class",
            "size-4 shrink-0 text-secondary-label",
          ),
          h.span.class("truncate").attr("dir", textDirection(title)).children(title),
          count > 1 &&
            h.span
              .class("shrink-0 rounded-full bg-muted px-1.5 text-xs text-secondary-label")
              .children(`+${count - 1}`),
        ),
    );

const scrollParent = (element: HTMLElement) => {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
  }
  return element;
};

const floating = (element: HTMLElement) => {
  element.removeAttribute("hidden");
  element.removeAttribute("id");
  element.setAttribute("aria-hidden", "true");
  Object.assign(element.style, {
    position: "fixed",
    left: "0px",
    top: "0px",
    margin: "0px",
    zIndex: "100",
    pointerEvents: "none",
  });
  return element;
};

/**
 * apps/web's heading drag: inside the list the heading lifts with the member rows under it and
 * follows the pointer vertically; outside it, `groupDragImage` follows instead. A native drag image is fixed at dragstart, so the
 * browser gets a blank one and both pictures are drawn on the body, out of a glass sidebar's clip.
 */
export const GroupDragImage = Mount.make("GroupDragImage", { args: {} }, (heading: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const document = heading.ownerDocument;
      let end: (() => void) | null = null;
      const start = (event: DragEvent) => {
        const template = heading.querySelector(IMAGE_SELECTOR);
        if (!(template instanceof HTMLElement) || event.dataTransfer === null) return;
        end?.();
        const blank = floating(document.createElement("div"));
        Object.assign(blank.style, { width: "1px", height: "1px", top: "-10px" });
        document.body.append(blank);
        event.dataTransfer.setDragImage(blank, 0, 0);

        const bounds = heading.getBoundingClientRect();
        const list = heading.closest("ul") ?? heading;
        const carried = [heading, ...membersOf(heading)];
        const height = (carried.at(-1) ?? heading).getBoundingClientRect().bottom - bounds.top;
        const lifted = document.createElement("ul");
        const ghost = template.cloneNode(true);
        if (!(ghost instanceof HTMLElement)) return;
        for (const row of carried) {
          const copy = row.cloneNode(true);
          if (!(copy instanceof HTMLElement)) continue;
          copy.querySelector(IMAGE_SELECTOR)?.remove();
          copy.removeAttribute("draggable");
          lifted.append(copy);
        }
        lifted.className =
          "flex flex-col gap-px rounded-md bg-sidebar text-sidebar-foreground shadow-lg";
        floating(lifted).style.width = `${bounds.width}px`;
        floating(ghost);
        const hide = (hidden: boolean) => {
          for (const row of carried) {
            if (hidden) row.style.visibility = "hidden";
            else row.style.removeProperty("visibility");
          }
        };
        const grab = event.clientY - bounds.top;
        const move = (x: number, y: number) => {
          const area = list.getBoundingClientRect();
          if (x < area.left || x > area.right) {
            lifted.remove();
            hide(false);
            ghost.style.transform = `translate(${x}px, ${y}px)`;
            if (!ghost.isConnected) document.body.append(ghost);
            return;
          }
          const view = scrollParent(list).getBoundingClientRect();
          const top = Math.min(Math.max(y - grab, view.top), view.bottom - height);
          ghost.remove();
          lifted.style.transform = `translate(${bounds.left}px, ${top}px)`;
          if (!lifted.isConnected) document.body.append(lifted);
          hide(true);
        };
        const over = (dragged: DragEvent) => move(dragged.clientX, dragged.clientY);
        const finish = () => end?.();
        // Changing the source in its dragstart can cancel the drag, so the lift waits a frame.
        const frame = requestAnimationFrame(() => {
          blank.remove();
          move(event.clientX, event.clientY);
        });
        document.addEventListener("dragover", over, true);
        document.addEventListener("drop", finish, true);
        heading.addEventListener("dragend", finish);
        end = () => {
          end = null;
          cancelAnimationFrame(frame);
          document.removeEventListener("dragover", over, true);
          document.removeEventListener("drop", finish, true);
          heading.removeEventListener("dragend", finish);
          blank.remove();
          lifted.remove();
          ghost.remove();
          hide(false);
        };
      };
      heading.addEventListener("dragstart", start);
      return () => {
        heading.removeEventListener("dragstart", start);
        end?.();
      };
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.as(Component.noop)),
);
