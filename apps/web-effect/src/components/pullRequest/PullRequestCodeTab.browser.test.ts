import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Component from "effect/ui/Component";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import { sourceControlBrowserApp } from "../../../testkit/PlayApp.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { shouldTypeToFocusComposer } from "../composer/promptEditor/typeToFocus.ts";
import { CodeTopLine } from "./codeViewTop.ts";
import { codePlaceKey, PullRequestCodeTab, savedCodePlace } from "./PullRequestCodeTab.ts";

const LINES = 80;
const filePatch = (path: string) =>
  [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${LINES} @@`,
    ...Array.from({ length: LINES }, (_, index) => `+export const line${index + 1} = ${index};`),
    "",
  ].join("\n");
const PAGES: Record<
  string,
  { readonly paths: ReadonlyArray<string>; readonly next: string | null }
> = {
  first: { paths: ["src/f0.ts", "src/f1.ts", "src/f2.ts"], next: "p2" },
  // Enough files that the first leaves the list's overscan.
  p2: { paths: Array.from({ length: 7 }, (_, index) => `src/f${index + 3}.ts`), next: null },
};

// The memory host, with the pull request's diff in two pages.
const pagedDiff = Layer.effect(
  SourceControlApi.SourceControlApi,
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    return SourceControlApi.SourceControlApi.of({
      ...api,
      pullRequestDiff: (input) => {
        const page = PAGES[input.cursor ?? "first"];
        return Effect.succeed({
          patch: (page?.paths ?? []).map(filePatch).join(""),
          truncated: false,
          nextCursor: page?.next ?? null,
        });
      },
    });
  }),
);

const REFERENCE = {
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 50688,
};

const HostProps = Schema.Struct({
  revealUrl: Schema.optional(Schema.String),
  revealPath: Schema.optional(Schema.String),
  revealLine: Schema.optional(CodeTopLine),
});

const makeHost = (diff: typeof pagedDiff) =>
  Html.component({
    name: "PullRequestCodeTabHost",
    props: HostProps,
    model: Schema.Null,
    message: Schema.Never,
  })
    .make({
      init: () => null,
      update: ($) => $.model,
      view: (h) =>
        I18n(h, {
          props: {},
          view: () =>
            Toast.Provider(h, {
              children: [
                h.div.class("flex h-[400px] w-[700px] flex-col").children(
                  PullRequestCodeTab(h, {
                    props: {
                      reference: REFERENCE,
                      theme: "dark",
                      headSha: null,
                      commits: [],
                      reviewThreads: [],
                      pendingComments: [],
                      canInlineComment: false,
                      canRangeComment: false,
                      canMarkViewed: false,
                      ...h.props,
                    },
                  }),
                ),
              ],
            }),
        }),
    })
    .pipe(Component.provide(diff), Component.provide(ImageLightbox.layer));
const Host = makeHost(pagedDiff);

const mountTabWith = (props: typeof HostProps.Type, host = Host) =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(host, props, container));
    return container;
  });
const mountTab = mountTabWith({});

const scrollerOf = (container: Element) =>
  container.querySelector<HTMLElement>("[data-diff-scroll]");

/** `path`'s item in the file list, while the list draws it. */
const fileItem = (container: Element, path: string) => {
  for (const item of container.querySelectorAll<HTMLElement>("[data-key]")) {
    if (item.dataset.key === path) return item;
  }
  return null;
};

/** The added line's row in `path`'s drawn diff. */
const row = (container: Element, path: string, line: number) =>
  fileItem(container, path)
    ?.querySelector("diffs-container")
    ?.shadowRoot?.querySelector(`[data-code] [data-line="${line}"]`) ?? null;

/** How far `path`'s line sits below the sticky file header; null while it is not drawn. */
const belowHeader = (container: Element, path: string, line: number) => {
  const scroller = scrollerOf(container);
  const target = row(container, path, line);
  if (scroller === null || target === null) return null;
  return Math.round(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 32);
};

const poll = <A>(read: () => A) => expectElement.poll(read, { timeout: 20_000 });

it.live(
  "the Code tab comes back to the line it left, on a diff page loaded again for it, as apps/web (#50688)",
  () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const container = yield* mountTab;
          const loadMore = () =>
            [...container.querySelectorAll("button")].find(
              (button) => button.textContent?.trim() === "Load more files",
            );
          yield* Effect.promise(() => poll(() => loadMore() !== undefined).toBe(true));
          // More pages remain, so the count reads as a floor, as apps/web.
          expect(container.textContent).toContain("3+ files");
          loadMore()?.click();
          const scroller = scrollerOf(container);
          expect(scroller).not.toBeNull();
          // Scroll the second page's middle file until its line 37 is the first one under the header.
          yield* Effect.promise(async () => {
            await poll(() => {
              const offset = belowHeader(container, "src/f4.ts", 37);
              const file = fileItem(container, "src/f4.ts");
              if (scroller !== null) {
                // A file draws its lines only once it nears the viewport, a frame or more later;
                // scrolling on past it before then would leave it undrawn.
                if (offset !== null) scroller.scrollTop += offset;
                else if (file !== null) {
                  scroller.scrollTop +=
                    file.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
                } else scroller.scrollTop += 300;
              }
              return offset;
            }).toBe(0);
          });
          // The place is saved once the scroll settles.
          yield* Effect.promise(() =>
            poll(() => savedCodePlace(codePlaceKey(REFERENCE, null))?.top?.line?.lineNumber).toBe(
              37,
            ),
          );
        }),
      );

      const container = yield* mountTab;
      yield* Effect.promise(() => poll(() => belowHeader(container, "src/f4.ts", 37)).toBe(0));
      // It stays there rather than being pulled back to the file's top.
      for (let frame = 0; frame < 10; frame++) {
        yield* Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      }
      expect(belowHeader(container, "src/f4.ts", 37)).toBe(0);
    }).pipe(
      Effect.provide(
        sourceControlBrowserApp({
          storage: { local: { "t3code:client-settings:v1": `{"diffFilesCollapsed":false}` } },
        }),
      ),
    ),
);

/** `path`'s line, as apps/web's reveal leaves it: right under the file's sticky header. */
const revealsLine = (props: typeof HostProps.Type) =>
  Effect.gen(function* () {
    const container = yield* mountTabWith(props);
    yield* Effect.promise(() => poll(() => belowHeader(container, "src/f4.ts", 37)).toBe(0));
    // It stays there rather than being pulled back to the file's top.
    for (let frame = 0; frame < 10; frame++) {
      yield* Effect.promise(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    }
    expect(belowHeader(container, "src/f4.ts", 37)).toBe(0);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      sourceControlBrowserApp({
        storage: { local: { "t3code:client-settings:v1": `{"diffFilesCollapsed":false}` } },
      }),
    ),
  );

it.live("a diff link opens its file at the linked line, on a later diff page, as apps/web", () =>
  Effect.gen(function* () {
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest("SHA-256", new TextEncoder().encode("src/f4.ts")),
    );
    const hex = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    yield* revealsLine({
      revealUrl: `https://github.com/pingdotgg/t3code/pull/50688/files#diff-${hex}R37`,
    });
  }),
);

it.live("a review thread's location opens its file at the thread's line, as apps/web", () =>
  revealsLine({ revealPath: "src/f4.ts", revealLine: { lineNumber: 37, side: "additions" } }),
);

it.live("Space scrolls the Code tab instead of typing into chat, as apps/web (#51641)", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const container = yield* mountTab;
      yield* Effect.promise(() => poll(() => scrollerOf(container) !== null).toBe(true));
      const space = {
        key: " ",
        code: "Space",
        meta: false,
        ctrl: false,
        alt: false,
        shift: false,
        composing: false,
        editable: false,
        modal: false,
        defaultPrevented: false,
      };
      expect(shouldTypeToFocusComposer(space, scrollerOf(container))).toBe(false);
      expect(shouldTypeToFocusComposer({ ...space, shift: true }, scrollerOf(container))).toBe(
        false,
      );
    }),
  ).pipe(
    Effect.provide(
      sourceControlBrowserApp({ storage: { local: { "t3code:client-settings:v1": `{}` } } }),
    ),
  ),
);

/** Chromium before 137 has no composed ranges, and Safari 16.4 no shadow selection at all. */
const withoutSelectionApis = (shadowSelection: boolean) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const { getComposedRanges } = Selection.prototype;
      const own = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "getSelection");
      Reflect.deleteProperty(Selection.prototype, "getComposedRanges");
      if (!shadowSelection) Reflect.deleteProperty(ShadowRoot.prototype, "getSelection");
      return { getComposedRanges, own };
    }),
    ({ getComposedRanges, own }) =>
      Effect.sync(() => {
        Selection.prototype.getComposedRanges = getComposedRanges;
        if (own) Object.defineProperty(ShadowRoot.prototype, "getSelection", own);
      }),
  );

it.live.each([
  { engine: "with composed ranges", setUp: Effect.void },
  { engine: "without composed ranges", setUp: withoutSelectionApis(true) },
  { engine: "without shadow selections", setUp: withoutSelectionApis(false) },
])(
  "copies a selection after its whole file has scrolled out of the Code tab, $engine, as apps/web (#64690)",
  ({ setUp }) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* setUp;
        const container = yield* mountTab;
        const loadMore = () =>
          [...container.querySelectorAll("button")].find(
            (button) => button.textContent?.trim() === "Load more files",
          );
        // Every page, from the top, where an earlier test may have left the tab elsewhere.
        yield* Effect.promise(() =>
          poll(() => {
            loadMore()?.click();
            const scroller = scrollerOf(container);
            if (scroller !== null) scroller.scrollTop = 0;
            return (
              container.textContent?.includes("10 files") === true &&
              row(container, "src/f0.ts", 6) !== null
            );
          }).toBe(true),
        );
        // A drag, because Safari 16.4 leaves only the pointer to go by.
        yield* Effect.promise(() =>
          userEvent.dragAndDrop(row(container, "src/f0.ts", 1)!, row(container, "src/f0.ts", 6)!, {
            // From the end of line 1: the gutter's comment button covers the start of a row.
            sourcePosition: { x: 400, y: 8 },
            targetPosition: { x: 400, y: 8 },
          }),
        );
        const scroller = scrollerOf(container)!;
        yield* Effect.promise(() =>
          poll(() => {
            // In one jump, as End: every drawn file unmounts before the next ones mount.
            scroller.scrollTop = scroller.scrollHeight;
            return container.querySelector('[data-key="src/f0.ts"]');
          }).toBeNull(),
        );

        const clipboardData = new DataTransfer();
        (document.activeElement ?? document.body).dispatchEvent(
          new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
        );
        expect(clipboardData.getData("text/plain")).toBe(
          "\n" +
            Array.from(
              { length: 5 },
              (_, index) => `export const line${index + 2} = ${index + 1};`,
            ).join("\n"),
        );
      }),
    ).pipe(
      Effect.provide(
        sourceControlBrowserApp({
          storage: { local: { "t3code:client-settings:v1": `{"diffFilesCollapsed":false}` } },
        }),
      ),
    ),
);

// A file changed at line 50 only: the rest of its 100 lines sit folded around that hunk.
const CONTEXT_FILE = "src/ctx.ts";
const contextLine = (line: number, changed = false) =>
  `export const v${line} = ${changed ? "changed" : line};\n`;
const contextOld = Array.from({ length: 100 }, (_, index) => contextLine(index + 1)).join("");
const contextNew = Array.from({ length: 100 }, (_, index) =>
  contextLine(index + 1, index + 1 === 50),
).join("");
const contextPatch = [
  `diff --git a/${CONTEXT_FILE} b/${CONTEXT_FILE}`,
  `--- a/${CONTEXT_FILE}`,
  `+++ b/${CONTEXT_FILE}`,
  "@@ -47,7 +47,7 @@",
  ...[47, 48, 49].map((line) => ` ${contextLine(line).trimEnd()}`),
  `-${contextLine(50).trimEnd()}`,
  `+${contextLine(50, true).trimEnd()}`,
  ...[51, 52, 53].map((line) => ` ${contextLine(line).trimEnd()}`),
  "",
].join("\n");
const contextDiff = Layer.effect(
  SourceControlApi.SourceControlApi,
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    return SourceControlApi.SourceControlApi.of({
      ...api,
      pullRequestDiff: () =>
        Effect.succeed({ patch: contextPatch, truncated: false, nextCursor: null }),
      pullRequestDiffFileContents: () =>
        Effect.succeed({ oldContents: contextOld, newContents: contextNew }),
    });
  }),
);

it.live(
  "a diff link to lines outside the diff selects them and opens the folded lines around them, as apps/web",
  () =>
    Effect.gen(function* () {
      const digest = yield* Effect.promise(() =>
        crypto.subtle.digest("SHA-256", new TextEncoder().encode(CONTEXT_FILE)),
      );
      const hex = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      const container = yield* mountTabWith(
        { revealUrl: `https://github.com/pingdotgg/t3code/pull/50688/files#diff-${hex}R5-R8` },
        makeHost(contextDiff),
      );
      const selected = () =>
        [
          ...(fileItem(container, CONTEXT_FILE)
            ?.querySelector("diffs-container")
            ?.shadowRoot?.querySelectorAll("[data-code] [data-line][data-selected-line]") ?? []),
        ].map((line) => Number(line.getAttribute("data-line")));
      yield* Effect.promise(() => poll(() => selected()).toEqual([5, 6, 7, 8]));
      // The range sits right under the file's sticky header, not at the file's top.
      yield* Effect.promise(() => poll(() => belowHeader(container, CONTEXT_FILE, 5)).toBe(0));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        sourceControlBrowserApp({
          storage: { local: { "t3code:client-settings:v1": `{"diffFilesCollapsed":false}` } },
        }),
      ),
    ),
);

it.live.each([
  { name: "a removed line", anchor: "L50", rows: ["50 change-deletion"] },
  {
    name: "a range from folded lines to a removed one",
    anchor: "L40-L50",
    rows: [
      ...Array.from({ length: 7 }, (_, i) => `${40 + i} context-expanded`),
      ...[47, 48, 49].map((line) => `${line} context`),
      "50 change-deletion",
    ],
  },
])("a diff link to $name selects it and shows it, as apps/web", ({ anchor, rows }) =>
  Effect.gen(function* () {
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest("SHA-256", new TextEncoder().encode(CONTEXT_FILE)),
    );
    const hex = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const container = yield* mountTabWith(
      { revealUrl: `https://github.com/pingdotgg/t3code/pull/50688/files#diff-${hex}${anchor}` },
      makeHost(contextDiff),
    );
    const selected = () =>
      [
        ...(fileItem(container, CONTEXT_FILE)
          ?.querySelector("diffs-container")
          ?.shadowRoot?.querySelectorAll("[data-code] [data-line][data-selected-line]") ?? []),
      ].map((line) => `${line.getAttribute("data-line")} ${line.getAttribute("data-line-type")}`);
    yield* Effect.promise(() => poll(() => selected()).toEqual(rows));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      sourceControlBrowserApp({
        storage: { local: { "t3code:client-settings:v1": `{"diffFilesCollapsed":false}` } },
      }),
    ),
  ),
);
