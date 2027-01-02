import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import * as Mount from "effect/ui/Mount";
import { it } from "@effect/vitest";
import { expect as expectBrowser } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { TrackSidebarResize } from "../Sidebar.ts";

const reported: Array<string> = [];

const RailHost = Html.component({
  name: "SidebarRailHost",
  model: Schema.Struct({}),
  message: Schema.String,
}).make({
  init: () => ({}),
  update: ($, report) => {
    reported.push(report);
    return $.model;
  },
  view: (h) =>
    h.div
      .class("fixed inset-y-0 left-0 w-[600px]")
      .children(
        h.div
          .class("absolute inset-y-0 left-[280px] w-1")
          .onMount(
            TrackSidebarResize({ minWidth: 200 }).pipe(
              Mount.map((drag) => ("width" in drag ? `${drag._tag} ${drag.width}` : drag._tag)),
            ),
          ),
      ),
});

const pointer = (target: EventTarget, type: string, clientX: number) =>
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, clientX }),
  );

const take = () => reported.splice(0);
const reports = (expected: ReadonlyArray<string>) =>
  Effect.promise(() => expectBrowser.poll(() => reported).toEqual(expected)).pipe(
    Effect.andThen(Effect.sync(take)),
  );

it.live(
  "an interrupted sidebar drag keeps its width and never collapses, and a dragging double-click resets nothing, as apps/web (#69687)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (element) => Effect.sync(() => element.remove()),
      );
      yield* Layer.build(BrowserHost.mount(RailHost, {}, container));
      const rail = container.querySelector(".left-\\[280px\\]")!;
      const doubleClick = () => {
        pointer(rail, "pointerdown", 280);
        pointer(window, "pointerup", 280);
        rail.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      };
      // A plain double-click resets the width; its report also says the mount is listening.
      yield* Effect.promise(() =>
        expectBrowser
          .poll(() => {
            if (reported.length === 0) doubleClick();
            return reported[0];
          })
          .toBe("DoubleClicked"),
      );
      // Reports keep their order, so once this drag's release is in, every probe's report is too.
      pointer(rail, "pointerdown", 280);
      pointer(window, "pointermove", 290);
      pointer(window, "pointerup", 290);
      yield* Effect.promise(() => expectBrowser.poll(() => reported.at(-1)).toBe("Released 290"));
      take();

      // The window losing focus mid-drag keeps the dragged width.
      pointer(rail, "pointerdown", 280);
      pointer(window, "pointermove", 320);
      window.dispatchEvent(new Event("blur"));
      pointer(window, "pointermove", 400);
      yield* reports(["Resized 320", "Released 320"]);

      // Past the collapse point, an interrupted drag leaves the sidebar open.
      pointer(rail, "pointerdown", 280);
      pointer(window, "pointermove", 10);
      pointer(window, "pointercancel", 10);
      yield* reports(["PassedCollapse", "CancelledCollapse"]);

      // A double-click whose second press dragged keeps the dragged width.
      pointer(rail, "pointerdown", 280);
      pointer(window, "pointermove", 330);
      pointer(window, "pointerup", 330);
      rail.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      yield* reports(["Resized 330", "Released 330"]);
      // Its reports are in; no reset follows them.
      doubleClick();
      yield* reports(["DoubleClicked"]);
    }),
);
