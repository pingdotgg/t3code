import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { memoryEnvironmentId } from "../services/T3Server.test-fixtures.ts";
import {
  DiffViewEvents,
  DiffViewNoDeps,
  FocusSurface,
  TrapSheetFocus,
  trappedFocusTarget,
} from "./DiffView.ts";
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

      // While the chat's details popover is open over it, the sheet is no longer modal, so the
      // popover takes presses, and Tab stays in the two instead.
      s.props({ ...props, detailsOpen: true })
        .expectMount(TrapSheetFocus({}))
        .expect(Locator.attr("data-sheet"))
        .toHaveAttributes({ closedby: false });
    }),
  );

  it("cycles Tab through the sheet and the details popover over it", () => {
    const sheet = ["sheet-close", "sheet-tab"];
    const popover = ["details-branch", "details-close"];
    const regions = [
      { contains: (node: string) => node.startsWith("sheet"), tabbables: sheet },
      { contains: (node: string) => node.startsWith("details"), tabbables: popover },
    ];
    const tab = (from: string | null, backward = false) =>
      trappedFocusTarget(regions, from, backward);

    // Within a region, the browser moves focus; at its end, the next region takes it.
    assert.isNull(tab("sheet-close"));
    assert.strictEqual(tab("sheet-tab"), "details-branch");
    assert.strictEqual(tab("details-close"), "sheet-close");
    assert.strictEqual(tab("sheet-close", true), "details-close");
    assert.strictEqual(tab("details-branch", true), "sheet-tab");
    // Focus on the page behind comes back in; on the sheet itself, Tab moves it as usual.
    assert.strictEqual(tab("chat-composer"), "sheet-close");
    assert.strictEqual(tab(null, true), "details-close");
    assert.isNull(tab("sheet-dialog"));
  });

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

describe("DiffView linked-thread tab", () => {
  it.effect("names the thread where it is until its own title loads", () =>
    Effect.gen(function* () {
      const surface = {
        id: "linked-thread:studio-tab",
        kind: "linked-thread",
        path: ThreadId.make("thread-remote-1"),
        revealLine: 0,
        viaEnvironmentId: memoryEnvironmentId,
        environmentId: EnvironmentId.make("studio"),
        label: "Studio",
        title: null,
      } as const;
      const s = yield* HtmlScene.make(DiffViewNoDeps, props);
      s.given((model) => ({ ...model, surfaces: [surface], activeId: surface.id }))
        .keepPending("config")
        .keepPending("diffContext")
        .expectMount(resizeDrag)
        .expect(HtmlLocator.role("tab", { name: "Thread on Studio" }))
        .toExist()
        .expect(HtmlLocator.role("tabpanel", { name: "Thread on Studio" }))
        .toExist();

      const titled = yield* HtmlScene.make(DiffViewNoDeps, props);
      titled
        .given((model) => ({
          ...model,
          surfaces: [{ ...surface, title: "Audit tests" }],
          activeId: surface.id,
        }))
        .keepPending("config")
        .keepPending("diffContext")
        .expectMount(resizeDrag)
        .expect(HtmlLocator.role("tab", { name: "Audit tests" }))
        .toExist();
    }),
  );
});
