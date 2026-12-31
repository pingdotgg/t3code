import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as Component from "effect/ui/Component";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { expect as expectElement } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { initialMemoryIssues } from "../../../testkit/fixtures/SourceControl.ts";
import { PRIMARY_ENVIRONMENT_ID, sourceControlBrowserApp } from "../../../testkit/PlayApp.ts";
import { I18n } from "../../i18n/I18n.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";
import { Toast } from "../../ui/index.ts";
import { IssueDetailPanel } from "./IssueDetailPanel.ts";

const github = initialMemoryIssues().find((issue) => issue.detail.key === "98")!;
const gitlab = {
  ...github,
  detail: {
    ...github.detail,
    tracker: IssueTrackerKind.make("gitlab"),
    host: "gitlab.com",
    scope: "acme/api",
    url: "https://gitlab.com/acme/api/-/issues/98",
  },
};

const Host = Html.component({
  name: "IssueDetailPanelHost",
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
              IssueDetailPanel(h, {
                props: {
                  reference: {
                    environmentId: PRIMARY_ENVIRONMENT_ID,
                    projectId: gitlab.detail.projectId,
                    tracker: gitlab.detail.tracker,
                    host: gitlab.detail.host,
                    scope: gitlab.detail.scope,
                    key: gitlab.detail.key,
                  },
                  theme: "light",
                },
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide(LiveServerConfig.layer), Component.provide(ImageLightbox.layer));

it.live(
  "a GitLab issue's description preview shows an uploaded image from its project, as apps/web (#66269)",
  () =>
    Effect.gen(function* () {
      const container = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement("div"))),
        (container) => Effect.sync(() => container.remove()),
      );
      yield* Layer.build(BrowserHost.mount(Host, {}, container));
      const upload = `/uploads/${"0".repeat(32)}/crash.png`;

      yield* Effect.promise(() =>
        userEvent.click(page.getByRole("button", { name: "Edit description" })),
      );
      yield* Effect.promise(() =>
        userEvent.fill(page.getByRole("textbox", { name: "Description" }), `![crash](${upload})`),
      );
      yield* Effect.promise(() => userEvent.click(page.getByRole("button", { name: "Preview" })));
      yield* Effect.promise(() =>
        expectElement
          .poll(() => container.querySelector<HTMLImageElement>("img[alt='crash']")?.src)
          .toBe(`https://gitlab.com/acme/api${upload}`),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(sourceControlBrowserApp({ primary: { issues: { hosted: [gitlab] } } })),
    ),
);

it.live("Preview then Write keeps the description's selection and undo history, as apps/web", () =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, {}, container));
    const field = () =>
      container.querySelector<HTMLTextAreaElement>("textarea[aria-label='Description']")!;

    yield* Effect.promise(() =>
      userEvent.click(page.getByRole("button", { name: "Edit description" })),
    );
    yield* Effect.promise(() => expectElement.poll(field).not.toBeNull());
    const saved = field().value;
    field().focus();
    field().setSelectionRange(saved.length, saved.length);
    yield* Effect.promise(() => userEvent.keyboard(" plus typed words"));
    const typed = `${saved} plus typed words`;
    yield* Effect.promise(() => expectElement.poll(() => field().value).toBe(typed));
    field().setSelectionRange(saved.length + 1, saved.length + 5, "forward");

    yield* Effect.promise(() => userEvent.click(page.getByRole("button", { name: "Preview" })));
    yield* Effect.promise(() => expectElement.poll(() => field()?.offsetParent ?? null).toBeNull());
    yield* Effect.promise(() => userEvent.click(page.getByRole("button", { name: "Write" })));
    yield* Effect.promise(() =>
      expectElement.poll(() => document.activeElement === field()).toBe(true),
    );
    expectElement(field().value).toBe(typed);
    expectElement([field().selectionStart, field().selectionEnd]).toEqual([
      saved.length + 1,
      saved.length + 5,
    ]);

    // The browser's own undo still takes the typing back.
    document.execCommand("undo");
    yield* Effect.promise(() => expectElement.poll(() => field().value).toBe(saved));
  }).pipe(
    Effect.scoped,
    Effect.provide(sourceControlBrowserApp({ primary: { issues: { hosted: [gitlab] } } })),
  ),
);
