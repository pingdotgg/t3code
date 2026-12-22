import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";

import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import {
  DiffViewEvents,
  DiffViewNoDeps,
  filesRevisionOf,
  TrackFullscreen,
  TrapSheetFocus,
  trappedFocusTarget,
} from "./DiffView.ts";
import { RightPanelStore } from "./app/appCommands.ts";
import { emptyStore } from "./app/appState.ts";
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
  siblingMin: 360,
  maxFraction: 0.7,
});

describe("DiffView sheet", () => {
  it.effect("carries the thread details toggle, and lets the details popover take input", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DiffViewNoDeps, props);
      s.shared(RightPanelStore, emptyStore("rightPanel"))
        .given((model) => ({ ...model, sheet: true }))
        .keepPending("config")
        .keepPending("diffContext")
        .expectMount(resizeDrag)
        .expectMount(TrackFullscreen({}))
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

  it.effect("keeps the sheet while a video is fullscreen and the viewport grows (#52021)", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DiffViewNoDeps, props);
      s.shared(RightPanelStore, emptyStore("rightPanel"))
        .keepPending("config")
        .keepPending("diffContext")
        .expectMount(resizeDrag)
        .expectMount(TrackFullscreen({}))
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
      s.shared(RightPanelStore, emptyStore("rightPanel"))
        .keepPending("config")
        .keepPending("diffContext")
        .expectMount(resizeDrag)
        .expectMount(TrackFullscreen({}))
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
        viaEnvironmentId: LOCAL_ENVIRONMENT_ID,
        environmentId: EnvironmentId.make("studio"),
        label: "Studio",
        title: null,
      } as const;
      const s = yield* HtmlScene.make(DiffViewNoDeps, props);
      s.shared(RightPanelStore, emptyStore("rightPanel"))
        .given((model) => ({ ...model, surfaces: [surface], activeId: surface.id }))
        .keepPending("config")
        .keepPending("diffContext")
        .expectMount(resizeDrag)
        .expectMount(TrackFullscreen({}))
        .expect(HtmlLocator.role("tab", { name: "Thread on Studio" }))
        .toExist()
        .expect(HtmlLocator.role("tabpanel", { name: "Thread on Studio" }))
        .toExist();

      const titled = yield* HtmlScene.make(DiffViewNoDeps, props);
      titled
        .shared(RightPanelStore, emptyStore("rightPanel"))
        .given((model) => ({
          ...model,
          surfaces: [{ ...surface, title: "Audit tests" }],
          activeId: surface.id,
        }))
        .keepPending("config")
        .keepPending("diffContext")
        .expectMount(resizeDrag)
        .expectMount(TrackFullscreen({}))
        .expect(HtmlLocator.role("tab", { name: "Audit tests" }))
        .toExist();
    }),
  );
});

describe("DiffView browser tab favicon", () => {
  const tabId = "tab-1";
  const surface = { id: `browser:${tabId}`, kind: "preview", path: tabId, revealLine: 0 } as const;
  const session = {
    threadId: props.threadId,
    tabId,
    navStatus: { _tag: "Success", url: "https://example.com/docs", title: "Docs" },
    canGoBack: false,
    canGoForward: false,
    runtime: "server",
    updatedAt: "2026-12-02T00:00:00.000Z",
  } as const;
  const provider =
    "https://t2.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&nfrp=2&url=http%3A%2F%2Fexample.com&size=32";
  const captured = "data:image/png;base64,AAAA";
  const icon = Locator.tag("img");
  const browserTab = (pageUrl: string | null) =>
    HtmlScene.make(DiffViewNoDeps, props).pipe(
      Effect.map((s) =>
        s
          .shared(RightPanelStore, emptyStore("rightPanel"))
          .given((model) => ({
            ...model,
            surfaces: [surface],
            activeId: surface.id,
            sessions: { [tabId]: session },
            serverBrowser: true,
            tabFavicons:
              pageUrl === null ? {} : { [tabId]: { dataUrl: captured, pageUrl, capturedAt: 1 } },
          }))
          .keepPending("config")
          .keepPending("diffContext")
          .expectMount(resizeDrag)
          .expectMount(TrackFullscreen({})),
      ),
    );

  it.effect("shows the public provider's icon without a capture of the page's origin", () =>
    Effect.gen(function* () {
      (yield* browserTab(null)).expect(icon).toHaveAttribute("src", provider);
      (yield* browserTab("https://other.test/")).expect(icon).toHaveAttribute("src", provider);
    }),
  );

  it.effect("shows the desktop's capture first, giving way as sources fail, as apps/web", () =>
    Effect.gen(function* () {
      (yield* browserTab("https://example.com/"))
        .expect(icon)
        .toHaveAttribute("src", captured)
        .fire(icon, "error")
        .expect(icon)
        .toHaveAttribute("src", provider)
        .fire(icon, "error")
        .expect(icon)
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
          .expectMount(TrackFullscreen({}))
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
