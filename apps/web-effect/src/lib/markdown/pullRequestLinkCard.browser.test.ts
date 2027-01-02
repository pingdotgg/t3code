import * as Component from "effect/ui/Component";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { I18n } from "../../i18n/I18n.ts";
import { project, thread } from "../../../testkit/FakeServer.ts";
import {
  initialMemoryIssues,
  initialMemoryPullRequests,
} from "../../../testkit/fixtures/SourceControl.ts";
import { makeBrowserApp, PlayServers } from "../../../testkit/PlayApp.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { ChatMarkdown } from "../wordsMarkdown.ts";
import { MarkdownContextChip } from "./contextChips.ts";

const Host = Html.component({
  name: "PullRequestLinkCardHost",
  props: Schema.Struct({
    markdown: Schema.String,
    chips: Schema.optional(Schema.Array(MarkdownContextChip)),
    offline: Schema.optional(Schema.Boolean),
    changeRequest: Schema.optional(Schema.Struct({ provider: Schema.String, url: Schema.String })),
  }),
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
              h.p.children("Outside"),
              ChatMarkdown(h, {
                props: {
                  markdown: h.props.markdown,
                  theme: "dark",
                  className: "t3-words-markdown t3-chat-markdown",
                  findText: false,
                  ...(h.props.offline === true ? {} : { environmentId: LOCAL_ENVIRONMENT_ID }),
                  threadId: ThreadId.make("thread-1"),
                  ...(h.props.chips === undefined ? {} : { contextChips: h.props.chips }),
                  ...(h.props.changeRequest === undefined
                    ? {}
                    : { changeRequest: h.props.changeRequest }),
                },
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide(ImageLightbox.layer));

// The project's GitHub remote, which binds its issue links to its tracker.
// The page's machine holds the repository's pull requests and issues, and one project of it.
const app = makeBrowserApp({
  primary: {
    shell: {
      projects: [
        project({
          id: "proj-1",
          repositoryIdentity: {
            canonicalKey: "github.com/pingdotgg/t3code",
            provider: "github",
            displayName: "pingdotgg/t3code",
            owner: "pingdotgg",
            name: "t3code",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:pingdotgg/t3code.git",
            },
          },
        }),
      ],
      threads: [
        thread({ id: "thread-1", projectId: "proj-1", title: "Try Effect UI", branch: "main" }),
      ],
    },
    pullRequests: { hosted: initialMemoryPullRequests() },
    issues: { hosted: initialMemoryIssues() },
  },
});

const cardText = () =>
  document.querySelector("[data-slot='preview-card-popup']")?.textContent ?? null;
const tooltipText = () =>
  document.querySelector("[data-slot='tooltip-popup']")?.textContent ?? null;

it.live(
  "resting on an issue link shows its card, its title laid out in its own direction, as apps/web's IssueLinkPreview (#53955)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (container) => Effect.sync(() => container.remove()),
        );
        yield* Layer.build(
          BrowserHost.mount(
            Host,
            {
              markdown:
                "Tracked in [the issue](https://github.com/pingdotgg/t3code/issues/98) and [a lost one](https://github.com/pingdotgg/t3code/issues/404).",
            },
            container,
          ),
        );
        const link = (text: string) =>
          [...container.querySelectorAll("a")].find((a) => a.textContent === text) ?? null;
        const outside = () => container.querySelector("p") ?? container;
        yield* Effect.promise(() =>
          expect.poll(() => link("the issue"), { timeout: 20_000 }).not.toBeNull(),
        );

        yield* Effect.promise(() => userEvent.hover(link("the issue") ?? container));
        yield* Effect.promise(() =>
          expect
            .poll(cardText, { timeout: 20_000 })
            .toContain("Add @pierre/highlights syntax highlighting to Effect UI markdown"),
        );
        expect(cardText()).toContain("#98");
        expect(cardText()).toContain("Open");
        expect(
          document.querySelector("[data-slot='preview-card-popup'] p")?.getAttribute("dir"),
        ).toBe("ltr");
        yield* Effect.promise(() => userEvent.hover(outside()));
        yield* Effect.promise(() => expect.poll(cardText, { timeout: 5_000 }).toBeNull());

        // An issue its tracker can't read shows the link's URL.
        yield* Effect.promise(() => userEvent.hover(link("a lost one") ?? container));
        yield* Effect.promise(() =>
          expect
            .poll(tooltipText, { timeout: 20_000 })
            .toBe("https://github.com/pingdotgg/t3code/issues/404"),
        );
        expect(cardText()).toBeNull();
        expect((yield* PlayServers).primary.misses.splice(0)).toEqual([
          "local: issue 404, which the tracker does not hold",
        ]);
      }),
    ).pipe(Effect.provide(app)),
);

it.live(
  "a #number reference in another repository on the project's host shows its card, as apps/web (#62890)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const container = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement("div"))),
          (container) => Effect.sync(() => container.remove()),
        );
        // A pull request body from pingdotgg/infra, which no project checks out.
        yield* Layer.build(
          BrowserHost.mount(
            Host,
            {
              markdown: "Follows #138.",
              changeRequest: {
                provider: "github",
                url: "https://github.com/pingdotgg/infra/pull/1",
              },
            },
            container,
          ),
        );
        const link = () =>
          [...container.querySelectorAll("a")].find((a) => a.textContent === "#138") ?? null;
        yield* Effect.promise(() => expect.poll(link, { timeout: 20_000 }).not.toBeNull());
        // Focus opens the card as resting on the link does, and no other test can move it.
        link()?.focus();
        yield* Effect.promise(() =>
          expect
            .poll(cardText, { timeout: 20_000 })
            .toContain("fix(server): retry flaky provider handshakes"),
        );
      }),
    ).pipe(Effect.provide(app)),
);
