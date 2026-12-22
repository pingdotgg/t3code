import { ProjectId } from "@t3tools/contracts";
import { UiSchema } from "effect/ui";
import { BrowserHost, Html, HtmlSubscription } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { page, userEvent } from "vite-plus/test/browser";

import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { initialMemoryPullRequests } from "../../../testkit/fixtures/SourceControl.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";
import { I18n } from "../../i18n/I18n.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { PullRequestMarkdownTextarea } from "./PullRequestMarkdownTextarea.ts";

const HostMessage = UiSchema.TaggedEnum({
  ChangedValue: { value: Schema.String },
  PressedPageEscape: {},
});

// A comment box on a page that, like the pull request panel, takes an untaken Escape itself.
const CommentBox = Html.component({
  name: "CommentBox",
  model: Schema.Struct({ value: Schema.String, escapes: Schema.Number }),
  message: HostMessage,
}).make({
  init: () => ({ value: "", escapes: 0 }),
  update: {
    ChangedValue: ($, { value }) => $.evolve({ value }),
    PressedPageEscape: ($) => $.evolve({ escapes: $.model.escapes + 1 }),
  },
  subscriptions: () => [
    HtmlSubscription.onDocument("keydown", (press) =>
      press.key === "Escape" && !press.defaultPrevented
        ? HostMessage.PressedPageEscape()
        : undefined,
    ),
  ],
  view: (h, model) =>
    h.div.class("p-10").children(
      h.p.children(`Page escapes: ${model.escapes}`),
      h.button.attr("type", "button").children("Elsewhere"),
      I18n(h, {
        props: {},
        view: () =>
          PullRequestMarkdownTextarea(h, {
            key: "comment",
            props: {
              id: "comment",
              value: model.value,
              scope: {
                environmentId: LOCAL_ENVIRONMENT_ID,
                projectId: ProjectId.make("proj-1"),
                mentions: true,
                referenceSigils: ["#"],
              },
              label: "Comment",
              rows: 4,
            },
            onEmit: (event) =>
              event._tag === "ChangedValue"
                ? HostMessage.ChangedValue({ value: event.value })
                : undefined,
          }),
      }),
    ),
});

const step = <A>(run: () => Promise<A>) => Effect.promise(run);

const mount = Effect.gen(function* () {
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(
    BrowserHost.mount(CommentBox, {}, container).pipe(
      Layer.provide(
        SourceControlApi.layer.pipe(
          Layer.provideMerge(
            makeBrowserApp({ primary: { pullRequests: { hosted: initialMemoryPullRequests() } } }),
          ),
        ),
      ),
    ),
  );
});

const box = page.getByRole("combobox", { name: "Comment" });
const users = page.getByRole("listbox", { name: "Mention a user" });

it.live(
  "Escape closes the comment box's suggestions without reaching the page, and a press outside closes them, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* mount;
      yield* step(async () => {
        await userEvent.click(box);
        await userEvent.keyboard("@");
        // A new sigil lists the host's users at once, before typing pauses.
        await expect.element(users.getByRole("option", { name: /theo/ })).toBeVisible();
        await userEvent.keyboard("{Escape}");
        await expect.element(users).not.toBeInTheDocument();
        await expect.element(page.getByText("Page escapes: 0")).toBeVisible();
        // With the list closed, Escape is the page's again.
        await userEvent.keyboard("{Escape}");
        await expect.element(page.getByText("Page escapes: 1")).toBeVisible();

        await userEvent.keyboard(" @j");
        await expect.element(users.getByRole("option", { name: /julius/ })).toBeVisible();
        // A press in the box itself keeps the list; one elsewhere closes it.
        await userEvent.click(box);
        await expect.element(users).toBeVisible();
        await userEvent.click(page.getByRole("button", { name: "Elsewhere" }));
        await expect.element(users).not.toBeInTheDocument();
        // Dismissed, not only blurred: coming back to the same mention keeps it closed.
        await userEvent.click(box);
        await expect.element(box).toHaveFocus();
        await expect.element(users).not.toBeInTheDocument();
      });
    }),
);
