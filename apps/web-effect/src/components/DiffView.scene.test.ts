import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";

import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import {
  DiffViewNoDeps,
  filesRevisionOf,
  KeepPanelTerminalFocus,
  ReturnPanelFocus,
  TrackFullscreen,
} from "./DiffView.ts";
import { RightPanelStore } from "./app/appCommands.ts";
import { emptyStore } from "./app/appState.ts";
import { TrackPanelRoom } from "./panel/panelWidth.ts";
import { TrackResizeDrag } from "./panel/resize.ts";

const props = {
  cwd: "/repo/codething-mvp",
  files: [],
  theme: "dark",
  threadId: ThreadId.make("thread-sheet"),
  environmentId: LOCAL_ENVIRONMENT_ID,
  terminalOpen: false,
  detailsOpen: false,
} as const;

// The panel's left-edge resize handle, mounted with the panel's width bounds.
const resizeDrag = TrackResizeDrag({
  axis: "x",
  direction: -1,
  min: 360,
  max: 3840,
  // The chat's room comes from TrackPanelRoom, so the handle keeps none of its own.
  siblingMin: 0,
  maxFraction: 0.7,
});

describe("DiffView sheet", () => {
  it.effect("keeps the sheet while a video is fullscreen and the viewport grows (#52021)", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DiffViewNoDeps, props);
      s.shared(RightPanelStore, emptyStore("rightPanel"))
        .keepPending("config")
        .keepPending("diffContext")
        .expectMount(resizeDrag)
        .expectMount(TrackPanelRoom({}))
        .expectMount(TrackFullscreen({}))
        .expectMount(ReturnPanelFocus({ open: true }))
        .expectMount(KeepPanelTerminalFocus({ modal: false }))
        .mediaQuery("(max-width: 980px)", true)
        .expect(Locator.attr("data-sheet"))
        .toExist()
        .mounted(TrackFullscreen, true)
        .mediaQuery("(max-width: 980px)", false)
        .expect(Locator.attr("data-sheet"))
        .toExist()
        .mounted(TrackFullscreen, false)
        .expect(Locator.attr("data-sheet"))
        .toBeAbsent();
    }),
  );
});

describe("DiffView Subagents tab", () => {
  it.effect(
    "marks the tab while a subagent asks for approval and says so in its name, as apps/web (#49751)",
    () =>
      Effect.gen(function* () {
        const s = yield* HtmlScene.make(DiffViewNoDeps, { ...props, subagents: true });
        s.shared(RightPanelStore, emptyStore("rightPanel"))
          .given((model) => ({
            ...model,
            surfaces: [
              { id: "subagents", kind: "subagents", path: "", revealLine: 0 },
              { id: "diff", kind: "diff", path: "", revealLine: 0 },
            ],
            activeId: "diff",
            subagents: { available: true, tab: "approval", key: null, activeKey: null },
          }))
          .keepPending("config")
          .keepPending("diffContext")
          .expectMount(resizeDrag)
          .expectMount(TrackPanelRoom({}))
          .expectMount(TrackFullscreen({}))
          .expectMount(ReturnPanelFocus({ open: true }))
          .expectMount(KeepPanelTerminalFocus({ modal: false }))
          // The tab's icon carries the dot, beside its button.
          .expect(Locator.className("bg-info"))
          .toHaveCount(1)
          .expect(Locator.attr("aria-label", "Subagents, needs approval"))
          .toExist();
      }),
  );
});

describe("DiffView open files", () => {
  it("read again after a checkout, reset or pull moves Git's HEAD, as apps/web (#56167)", () => {
    const main = { refName: "main", headSha: "aaa111" };
    assert.notStrictEqual(
      filesRevisionOf("turn-1", main),
      filesRevisionOf("turn-1", { ...main, headSha: "bbb222" }),
    );
    assert.strictEqual(filesRevisionOf("turn-1", { refName: "main" }), "turn-1:main");
    assert.strictEqual(filesRevisionOf("turn-1", null), "turn-1");
  });
});
