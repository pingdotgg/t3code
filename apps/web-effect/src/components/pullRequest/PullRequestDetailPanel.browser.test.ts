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
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { PullRequestDetailPanel } from "./PullRequestDetailPanel.ts";

const URL = "https://github.com/pingdotgg/t3code/pull/142";
const COMMENTS = 40;

// The memory host's pull request, with a long run of comments that each have their link.
const longActivity = Layer.effect(
  SourceControlApi.SourceControlApi,
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    return SourceControlApi.SourceControlApi.of({
      ...api,
      pullRequestActivity: (ref) =>
        Effect.map(api.pullRequestActivity(ref), (activity) => ({
          ...activity,
          comments: Array.from({ length: COMMENTS }, (_, index) => ({
            id: `c-${index + 1}`,
            kind: "issue-comment" as const,
            author: null,
            body: `Comment number ${index + 1}.\n\nWith a second paragraph.`,
            createdAt: new Date(Date.UTC(2026, 10, 26, 0, index)).toISOString(),
            url: `${URL}#issuecomment-${index + 1}`,
            path: null,
            reviewState: null,
            canEdit: false,
          })),
          commentCount: COMMENTS,
        })),
    });
  }),
).pipe(Layer.provide(SourceControlApiFixtures.layerMemory));

const Host = Html.component({
  name: "PullRequestDetailPanelHost",
  props: Schema.Struct({}),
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
              h.div.class("flex h-[500px] w-[700px] flex-col").children(
                PullRequestDetailPanel(h, {
                  props: {
                    reference: {
                      environmentId: EnvironmentId.make("memory"),
                      projectId: ProjectId.make("proj-1"),
                      host: "github.com",
                      repository: "pingdotgg/t3code",
                      number: 142,
                    },
                    theme: "dark",
                    revealRequest: { seq: 1, url: `${URL}#issuecomment-1` },
                  },
                }),
              ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(longActivity), Component.provide(ImageLightbox.layer));

it.live(
  "a link to a comment opens the Timeline on it, its run open and in view, as apps/web's revealUrl",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (container) => Effect.sync(() => container.remove()),
        );
        yield* Layer.build(BrowserHost.mount(Host, {}, container));
        const target = () => container.querySelector<HTMLElement>("[data-pr-link-target]");
        yield* Effect.promise(() =>
          expectElement
            .poll(() => target()?.textContent ?? "", { timeout: 20_000 })
            .toContain("Comment number 1."),
        );
        const scroller = target()?.closest<HTMLElement>(".overflow-y-auto") ?? null;
        expect(scroller).not.toBeNull();
        yield* Effect.promise(() =>
          expectElement
            .poll(
              () => {
                const box = target()?.getBoundingClientRect();
                const frame = scroller?.getBoundingClientRect();
                return box !== undefined && frame !== undefined
                  ? box.top >= frame.top - 1 && box.top < frame.bottom
                  : false;
              },
              { timeout: 20_000 },
            )
            .toBe(true),
        );
        expect(scroller?.scrollTop ?? 0).toBeGreaterThan(0);
      }),
    ).pipe(Effect.provide(LayersFixtures.makeBrowser())),
);
