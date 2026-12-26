import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { type PullRequestCheck } from "@t3tools/contracts/pullRequest";
import type * as View from "effect/ui/View";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";

import { appHostLayer } from "../components/App.ts";
import { ChecksPopover } from "../components/pullRequest/PullRequestChecksPopover.ts";
import {
  ListPullRequestPartitions,
  ListPullRequests,
  RestoredPullRequestList,
} from "../components/pullRequest/pullRequestListQueries.ts";
import { PullRequestsView } from "../components/PullRequestsView.ts";
import { I18n } from "../i18n/I18n.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";
import { sourceControlBrowserApp } from "../../testkit/PlayApp.ts";
import { Toast } from "../ui/index.ts";
import { ImageLightbox } from "../ui/ImageLightbox.ts";

// Development only (`?fixture=pull-requests`): the pull request page over the tests' fake
// host, and the checks popover's variants, so they can be looked at without a forge.

const check = (
  name: string,
  status: PullRequestCheck["status"],
  url: string | null = null,
): PullRequestCheck => ({ name, status, description: `${name} (${status})`, url });

const MIXED = [
  check("lint", "success"),
  check("typecheck", "success"),
  check("unit-tests", "failure", "https://example.com/ci/unit-tests"),
  check("e2e", "pending"),
  check("deploy-preview", "action-required", "https://github.com/o/r/actions/runs/1"),
  check("docs", "skipped"),
];
const RUNNING = [check("lint", "success"), check("e2e", "pending"), check("unit", "pending")];

const Gallery = Html.component({
  name: "PullRequestChecksFixtureGallery",
  props: Schema.Struct({}),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const cell = <R>(title: string, content: View.Content<never, R>) =>
      h.div
        .class("flex min-w-0 flex-col gap-1 rounded-lg border border-border p-2")
        .children(h.span.class("text-2xs text-muted-foreground").children(title), content);
    return h.section
      .class("grid shrink-0 grid-cols-2 gap-2 border-b border-border p-3 text-xs md:grid-cols-5")
      .children(
        cell(
          "failing",
          ChecksPopover(h, {
            key: "failing",
            checksState: "failing",
            checks: MIXED,
            variant: "count",
          }),
        ),
        cell(
          "count",
          ChecksPopover(h, {
            key: "count",
            checksState: "pending",
            checks: RUNNING,
            variant: "count",
          }),
        ),
        cell("icon", ChecksPopover(h, { key: "icon", checksState: "failing", checks: MIXED })),
        cell(
          "row words, read on open",
          ChecksPopover(h, {
            key: "lazy",
            checksState: "failing",
            label: mSource(msg("Checks failing")),
            reference: {
              environmentId: LOCAL_ENVIRONMENT_ID,
              projectId: ProjectId.make("proj-1"),
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 138,
            },
          }),
        ),
        cell(
          "stale",
          ChecksPopover(h, { key: "stale", checksState: "pending", checks: RUNNING, stale: true }),
        ),
      );
  },
});

const Page = Html.component({
  name: "PullRequestChecksFixture",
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
              h.div
                .class("flex h-dvh flex-col bg-background text-foreground")
                .children(
                  Gallery(h, { key: "gallery", props: {} }),
                  h.div
                    .class("min-h-0 flex-1")
                    .children(PullRequestsView(h, { key: "page", props: { theme: "dark" } })),
                ),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

export const mountPullRequestFixture = (root: HTMLElement) =>
  BrowserHost.mount(Page, {}, root).pipe(
    Layer.provide(
      Layer.mergeAll(
        ListPullRequests.layer,
        ListPullRequestPartitions.layer,
        RestoredPullRequestList.layer,
        Router.PatchSearch.toLayer(() => Effect.succeed("stale" as const)),
      ).pipe(Layer.provideMerge(sourceControlBrowserApp())),
    ),
    Layer.provide(appHostLayer),
  );
