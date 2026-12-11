import { BrowserHost, Html } from "effect/ui/html";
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
    h.ul.children(
      h.li
        .draggable({ "application/x-t3-thread-group": "group:active:g1" })
        .onMount(GroupDragImage({}))
        .children(h.span.children("Launch"), groupDragImage(h, "Launch", 3)),
    ),
});

it.live("a dragged group heading shows its name and how many more threads come, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Heading, {}, container));
    yield* Effect.promise(async () => {
      await expect.poll(() => container.querySelector("li")).not.toBe(null);
      const transfer = new DataTransfer();
      const images: Array<Element> = [];
      transfer.setDragImage = (image) => {
        images.push(image);
      };
      container
        .querySelector("li")
        ?.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: transfer }));
      expect(images).toHaveLength(1);
      expect(images[0]?.textContent).toBe("Launch+2");
      // Drawn off screen on the page's body, and gone once the drag has its picture.
      expect(images[0]?.parentElement).toBe(document.body);
      expect(images[0]?.getBoundingClientRect().right).toBeLessThanOrEqual(0);
      await expect.poll(() => images[0]?.isConnected).toBe(false);
    });
  }),
);
