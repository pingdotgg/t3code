import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Component } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import * as SettingsCoreApiFixtures from "../../services/SettingsCoreApi.test-fixtures.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { shouldTypeToFocusComposer } from "../composer/promptEditor/typeToFocus.ts";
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
  p2: { paths: ["src/f3.ts", "src/f4.ts", "src/f5.ts"], next: null },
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
).pipe(Layer.provide(SourceControlApiFixtures.layerMemory));

const REFERENCE = {
  environmentId: EnvironmentId.make("memory"),
  projectId: ProjectId.make("proj-1"),
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 50688,
};

const Host = Html.component({
  name: "PullRequestCodeTabHost",
  props: Schema.Struct({ revealUrl: Schema.optional(Schema.String) }),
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
                    ...(h.props.revealUrl === undefined ? {} : { revealUrl: h.props.revealUrl }),
                  },
                }),
              ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(pagedDiff), Component.provide(ImageLightbox.layer));

const mountTabWith = (props: { readonly revealUrl?: string }) =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, props, container));
    return container;
  });
const mountTab = mountTabWith({});

const scrollerOf = (container: Element) =>
  container.querySelector<HTMLElement>("[data-diff-scroll]");

/** The added line's row in `path`'s drawn diff. */
const row = (container: Element, path: string, line: number) => {
  for (const item of container.querySelectorAll<HTMLElement>("[data-key]")) {
    if (item.dataset.key !== path) continue;
    return (
      item
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector(`[data-code] [data-line="${line}"]`) ?? null
    );
  }
  return null;
};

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
              if (scroller !== null) {
                if (offset === null) scroller.scrollTop += 300;
                else scroller.scrollTop += offset;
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
        SettingsCoreApiFixtures.makeMemory({ client: { diffFilesCollapsed: false } }).pipe(
          Layer.provideMerge(LayersFixtures.makeBrowser()),
        ),
      ),
    ),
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
      SettingsCoreApiFixtures.makeMemory({ client: {} }).pipe(
        Layer.provideMerge(LayersFixtures.makeBrowser()),
      ),
    ),
  ),
);

// GitHub names a changed file by its path's SHA-256: this is `src/f4.ts`, on the second diff page.
const F4_DIGEST = "ed590210a8cec70c358b12fc59194862346c3693275e3600ee1dac9b2598636e";

it.live(
  "a link to a changed file loads the diff page that has it and scrolls to it, as apps/web's revealUrl",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const container = yield* mountTabWith({
          revealUrl: `https://github.com/pingdotgg/t3code/pull/50688/files#diff-${F4_DIGEST}`,
        });
        yield* Effect.promise(() => poll(() => belowHeader(container, "src/f4.ts", 1)).toBe(0));
      }),
    ).pipe(
      Effect.provide(
        SettingsCoreApiFixtures.makeMemory({ client: { diffFilesCollapsed: false } }).pipe(
          Layer.provideMerge(LayersFixtures.makeBrowser()),
        ),
      ),
    ),
);
