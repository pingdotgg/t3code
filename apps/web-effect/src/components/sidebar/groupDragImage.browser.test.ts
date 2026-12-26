import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { GroupDragImage, groupDragImage } from "./groupDragImage.ts";

const Heading = Html.component({
  name: "GroupHeadingDrag",
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.ul.style({ width: "200px" }).children(
      h.li
        .draggable({ "application/x-t3-thread-group": "group:active:g1" })
        .onMount(GroupDragImage({}))
        .children(h.span.children("Launch"), groupDragImage(h, "Launch", 3)),
      h.li.attr("data-outline-member", "").children("Plan"),
      h.li.attr("data-outline-member", "").children("Ship"),
      h.li.children("Elsewhere"),
    ),
});

it.live(
  "a dragged group heading lifts with its member rows inside the list, then shows its name and how many more threads come once outside, as apps/web",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Heading, {}, container));
      yield* Effect.promise(async () => {
        await expect.poll(() => container.querySelector("li")).not.toBe(null);
        const heading = container.querySelector("li");
        const transfer = new DataTransfer();
        const images: Array<Element> = [];
        transfer.setDragImage = (image) => {
          images.push(image);
        };
        heading?.dispatchEvent(
          new DragEvent("dragstart", {
            bubbles: true,
            dataTransfer: transfer,
            clientX: 20,
            clientY: 10,
          }),
        );
        // The browser's own picture would stay fixed for the whole drag, so it gets a blank one.
        expect(images).toHaveLength(1);
        expect(images[0]?.textContent).toBe("");
        const floating = () =>
          [...document.body.children].filter(
            (element) => element !== container && element.getAttribute("aria-hidden") === "true",
          );
        await expect
          .poll(() => floating().map((element) => element.textContent))
          .toEqual(["LaunchPlanShip"]);
        const rows = [...container.querySelectorAll("li")];
        expect(rows.map((row) => row.style.visibility)).toEqual(["hidden", "hidden", "hidden", ""]);

        document.dispatchEvent(new DragEvent("dragover", { clientX: 400, clientY: 30 }));
        expect(floating().map((element) => element.textContent)).toEqual(["Launch+2"]);
        expect(rows.map((row) => row.style.visibility)).toEqual(["", "", "", ""]);

        heading?.dispatchEvent(new DragEvent("dragend", { bubbles: true }));
        expect(floating()).toEqual([]);
      });
    }),
);
