import { ThreadId } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import { DiffViewEvents, DiffViewNoDeps, FocusSurface } from "./DiffView.ts";
import { TrackResizeDrag } from "./panel/resize.ts";

const props = {
  cwd: "/repo/codething-mvp",
  files: [],
  theme: "dark",
  threadId: ThreadId.make("thread-sheet"),
  environmentId: memoryEnvironmentId,
  terminalOpen: false,
  detailsOpen: false,
} as const;

// The panel's left-edge resize handle, mounted with the panel's width bounds.
const resizeDrag = TrackResizeDrag({
  axis: "x",
  direction: -1,
  min: 360,
  max: 3840,
  siblingMin: 360,
  maxFraction: 0.7,
});

describe("DiffView sheet", () => {
  it.effect("carries the thread details toggle, and lets the details popover take input", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DiffViewNoDeps, props);
      s.given((model) => ({ ...model, sheet: true }))
        .keepPending("config")
        .keepPending("diffContext")
        .expectMount(resizeDrag)
        .expect(Locator.attr("data-sheet"))
        .toHaveAttributes({ closedby: "any" })
        .click(Locator.attr("aria-label", "Toggle thread details panel"))
        .emitted(DiffViewEvents.RequestedToggleDetails());

      // While the chat's details popover is open over it, the sheet stops trapping input.
      s.props({ ...props, detailsOpen: true })
        .expect(Locator.attr("data-sheet"))
        .toHaveAttributes({ closedby: false });
    }),
  );

  it.effect("leaves the toggle to the chat header while the panel sits inline", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DiffViewNoDeps, props);
      s.keepPending("config")
        .keepPending("diffContext")
        .resolve(FocusSurface, true)
        .expectMount(resizeDrag)
        .expect(Locator.attr("aria-label", "Toggle thread details panel"))
        .toBeAbsent();
    }),
  );
});
