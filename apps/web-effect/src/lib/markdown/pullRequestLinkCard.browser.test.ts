import { Component } from "effect/ui";
import { BrowserHost, Html } from "effect/ui/html";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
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

const TITLE = "feat(web-effect): port T3 Code web app to @effect/ui";

const LINKS =
  "See [the port](https://github.com/pingdotgg/t3code/pull/142) and [Theo's note](https://github.com/pingdotgg/t3code/pull/142#issuecomment-1), [the docs](https://effect.website/docs) and [a lost one](https://github.com/pingdotgg/t3code/pull/999).";

const prChip = (contextId: string, number: number, title: string): MarkdownContextChip => ({
  contextId,
  kind: "pr-open",
  icon: "pr-open",
  fileIcon: null,
  title: null,
  ariaLabel: `Open Open pull request PR #${number}: ${title}`,
  pressable: true,
  hidden: false,
  pullRequest: {
    number,
    title,
    url: `https://github.com/pingdotgg/t3code/pull/${number}`,
    headBranch: "t3code/port",
    baseBranch: "main",
    state: "open",
    isDraft: false,
  },
});

const CHIPS =
  "Review [PR #142](t3-context://v1/review-comment/pr-142) and [PR #999](t3-context://v1/review-comment/pr-999).";
const chips = [prChip("pr-142", 142, "Port the web app"), prChip("pr-999", 999, "Lost change")];

const Host = Html.component({
  name: "PullRequestLinkCardHost",
  props: Schema.Struct({
    markdown: Schema.String,
    chips: Schema.optional(Schema.Array(MarkdownContextChip)),
    offline: Schema.optional(Schema.Boolean),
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

it.live("resting on a pull request link shows its card, as apps/web's PullRequestLinkPreview", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Host, { markdown: LINKS }, container));
      const link = () =>
        [...container.querySelectorAll("a")].find((a) => a.textContent === "the port") ?? null;
      yield* Effect.promise(() => expect.poll(link, { timeout: 20_000 }).not.toBeNull());

      yield* Effect.promise(() => userEvent.hover(link() ?? container));
      yield* Effect.promise(() => expect.poll(cardText, { timeout: 20_000 }).toContain(TITLE));
      expect(cardText()).toContain("pingdotgg/t3code#142");

      yield* Effect.promise(() => userEvent.hover(container.querySelector("p") ?? container));
      yield* Effect.promise(() => expect.poll(cardText, { timeout: 5_000 }).toBeNull());
    }),
  ).pipe(Effect.provide(app)),
);

it.live("other links, and a pull request link whose preview fails, show their URL", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Host, { markdown: LINKS }, container));
      const link = (text: string) =>
        [...container.querySelectorAll("a")].find((a) => a.textContent === text) ?? null;
      const outside = () => container.querySelector("p") ?? container;
      yield* Effect.promise(() =>
        expect.poll(() => link("the docs"), { timeout: 20_000 }).not.toBeNull(),
      );

      yield* Effect.promise(() => userEvent.hover(link("the docs") ?? container));
      yield* Effect.promise(() =>
        expect.poll(tooltipText, { timeout: 20_000 }).toBe("https://effect.website/docs"),
      );
      yield* Effect.promise(() => userEvent.hover(outside()));
      yield* Effect.promise(() => expect.poll(tooltipText, { timeout: 5_000 }).toBeNull());

      yield* Effect.promise(() => userEvent.hover(link("a lost one") ?? container));
      yield* Effect.promise(() =>
        expect
          .poll(tooltipText, { timeout: 20_000 })
          .toBe("https://github.com/pingdotgg/t3code/pull/999"),
      );
      expect(cardText()).toBeNull();
      yield* Effect.promise(() => userEvent.hover(outside()));
      yield* Effect.promise(() => expect.poll(tooltipText, { timeout: 5_000 }).toBeNull());
      expect((yield* PlayServers).primary.misses.splice(0)).toEqual([
        "local: pull request #999, which the host does not hold",
      ]);
    }),
  ).pipe(Effect.provide(app)),
);

it.live("a pull request chip shows the card, or its own details when no preview shows", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Host, { markdown: CHIPS, chips }, container));
      const chip = (text: string) =>
        [...container.querySelectorAll<HTMLElement>("[data-pull-request-chip]")].find(
          (element) => element.textContent === text,
        ) ?? null;
      const outside = () => container.querySelector("p") ?? container;
      yield* Effect.promise(() =>
        expect.poll(() => chip("PR #142"), { timeout: 20_000 }).not.toBeNull(),
      );
      expect(chip("PR #142")?.getAttribute("aria-label")).toBe(
        "Open Open pull request PR #142: Port the web app",
      );

      yield* Effect.promise(() => userEvent.hover(chip("PR #142") ?? container));
      yield* Effect.promise(() => expect.poll(cardText, { timeout: 20_000 }).toContain(TITLE));
      yield* Effect.promise(() => userEvent.hover(outside()));
      yield* Effect.promise(() => expect.poll(cardText, { timeout: 5_000 }).toBeNull());

      // apps/web's `fallback`: a failed preview shows what the chip carries.
      yield* Effect.promise(() => userEvent.hover(chip("PR #999") ?? container));
      yield* Effect.promise(() =>
        expect.poll(cardText, { timeout: 20_000 }).toContain("Pull request #999"),
      );
      expect(cardText()).toContain("Lost change");
      expect(cardText()).toContain("t3code/port");
      expect((yield* PlayServers).primary.misses.splice(0)).toEqual([
        "local: pull request #999, which the host does not hold",
      ]);
    }),
  ).pipe(Effect.provide(app)),
);

it.live("without an environment, a pull request chip's details show as its tooltip", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(
        BrowserHost.mount(Host, { markdown: CHIPS, chips, offline: true }, container),
      );
      const chip = () => container.querySelector<HTMLElement>("[data-pull-request-chip]");
      yield* Effect.promise(() => expect.poll(chip, { timeout: 20_000 }).not.toBeNull());
      yield* Effect.promise(() => userEvent.hover(chip() ?? container));
      yield* Effect.promise(() =>
        expect.poll(tooltipText, { timeout: 20_000 }).toContain("Port the web app"),
      );
      expect(tooltipText()).toContain("Pull request #142");
    }),
  ).pipe(Effect.provide(app)),
);

const threadChip: MarkdownContextChip = {
  contextId: "thread-ref",
  kind: "thread",
  icon: "thread",
  fileIcon: null,
  title: null,
  ariaLabel: null,
  pressable: true,
  hidden: false,
  thread: { environmentId: "", threadId: "thread-1" },
};

it.live("resting on a thread chip shows the thread's card, as apps/web's ThreadChipHoverCard", () =>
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
            markdown: "Continue [Try Effect UI](t3-context://v1/thread/thread-ref).",
            chips: [threadChip],
          },
          container,
        ),
      );
      const chip = () => container.querySelector<HTMLElement>("[data-thread-chip]");
      yield* Effect.promise(() => expect.poll(chip, { timeout: 20_000 }).not.toBeNull());
      expect(chip()?.title).toBe("");

      yield* Effect.promise(() => userEvent.hover(chip() ?? container));
      const card = () => document.querySelector("[data-thread-chip-card]")?.textContent ?? null;
      yield* Effect.promise(() =>
        expect.poll(card, { timeout: 20_000 }).toContain("codething-mvp"),
      );
      expect(card()).toContain("Try Effect UI");
      expect(card()).toContain("main");

      yield* Effect.promise(() => userEvent.hover(container.querySelector("p") ?? container));
      yield* Effect.promise(() => expect.poll(card, { timeout: 5_000 }).toBeNull());
    }),
  ).pipe(Effect.provide(app)),
);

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
