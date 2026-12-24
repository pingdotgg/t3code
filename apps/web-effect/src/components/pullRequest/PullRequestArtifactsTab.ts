import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { PullRequestArtifacts } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { pullRequestArtifactDocument } from "@t3tools/shared/pullRequestArtifact";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { ChevronRight, CodeXml, ExternalLink, FileText, PackageOpen } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import { Button, Empty, LucideIcon, SegmentedControl, Spinner } from "../../ui/index.ts";
import { OpenExternal } from "./listShared.ts";
import { PullRequestMarkdown } from "./PullRequestMarkdown.ts";
import { PullRequestRefArgs, toPullRequestRef } from "./pullRequestRef.ts";

type Item = PullRequestArtifacts["items"][number];

const htmlKey = (item: { readonly number: number; readonly updatedAt: string }) =>
  `${item.number}:${item.updatedAt}`;

export const PullRequestArtifactsTabMessage = UiSchema.TaggedEnum({
  LoadedArtifacts: { page: Schema.Number, artifacts: PullRequestArtifacts },
  FailedArtifacts: { page: Schema.Number, message: Schema.String },
  LoadedHtml: { key: Schema.String, html: Schema.NullOr(Schema.String) },
  FailedHtml: { key: Schema.String, message: Schema.String },
  ReceivedRefresh: { token: Schema.Number },
  PressedPage: { page: Schema.Number },
  ToggledItem: { number: Schema.Number },
  ChangedHtmlMode: { key: Schema.String, preview: Schema.Boolean },
  PressedOpen: { url: Schema.String },
});
const Message = PullRequestArtifactsTabMessage;
type Message = typeof Message.Type;

const Args = {
  reference: PullRequestRefArgs,
  headSha: Schema.NullOr(Schema.String),
  page: Schema.Number,
};

const artifactsInput = (args: {
  readonly reference: PullRequestRefArgs;
  readonly headSha: string | null;
  readonly page: number;
}) => ({
  ...toPullRequestRef(args.reference),
  page: args.page,
  ...(args.headSha === null ? {} : { headSha: args.headSha }),
});

/** apps/web's artifacts query: one page of the host's artifacts for the shown revision. */
export class LoadArtifacts extends Command.Service<LoadArtifacts>()("pullRequests/LoadArtifacts", {
  args: Args,
  success: Message,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return (args) =>
        api.pullRequestArtifacts(artifactsInput(args)).pipe(
          Effect.match({
            onSuccess: (artifacts) => Message.LoadedArtifacts({ page: args.page, artifacts }),
            onFailure: (error) =>
              Message.FailedArtifacts({
                page: args.page,
                message: SourceControlApi.describeSourceControlError(error),
              }),
          }),
        );
    }),
  );
}

/** One HTML artifact's document, read on its own as apps/web's HtmlArtifact does. */
export class LoadArtifactHtml extends Command.Service<LoadArtifactHtml>()(
  "pullRequests/LoadArtifactHtml",
  {
    args: { ...Args, number: Schema.Number, updatedAt: Schema.String },
    success: Message,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      return (args) => {
        const key = htmlKey(args);
        return api
          .pullRequestArtifacts({
            ...artifactsInput(args),
            html: { number: args.number, updatedAt: args.updatedAt },
          })
          .pipe(
            Effect.match({
              onSuccess: (artifacts) => Message.LoadedHtml({ key, html: artifacts.html ?? null }),
              onFailure: (error) =>
                Message.FailedHtml({
                  key,
                  message: SourceControlApi.describeSourceControlError(error),
                }),
            }),
          );
      };
    }),
  );
}

const HtmlState = Schema.Struct({
  html: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.String),
  /** apps/web's approval: the script-running preview shows only once asked for. */
  preview: Schema.Boolean,
});

/**
 * apps/web's PullRequestArtifactsTab: the host's artifacts for the shown revision, a page at a
 * time. A Markdown artifact expands in place; an HTML one shows its source, and runs in a
 * sandboxed frame without network access only once the reader picks Preview.
 */
export const PullRequestArtifactsTab = Html.component({
  name: "PullRequestArtifactsTab",
  props: Schema.Struct({
    reference: PullRequestRefArgs,
    headSha: Schema.NullOr(Schema.String),
    /** The host's artifacts page; an artifact's own page is under it, by number. */
    url: Schema.String,
    openLabel: Schema.String,
    theme: Schema.Literals(["dark", "light"]),
    detail: Schema.Struct({
      provider: SourceControlProviderKind,
      url: Schema.String,
      repository: Schema.optional(Schema.String),
      workspaceRoot: Schema.optional(Schema.String),
    }),
    refreshToken: Schema.Number,
  }),
  model: Schema.Struct({
    page: Schema.Number,
    expanded: Schema.NullOr(Schema.Number),
    artifacts: Schema.NullOr(PullRequestArtifacts),
    error: Schema.NullOr(Schema.String),
    loading: Schema.Boolean,
    appliedRefresh: Schema.Number,
    html: Schema.Record(Schema.String, HtmlState),
  }),
  message: Message,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        page: 1,
        expanded: null,
        artifacts: null,
        error: null,
        loading: true,
        appliedRefresh: $.props.refreshToken,
        html: {},
      }).run(
        LoadArtifacts.make({ reference: $.props.reference, headSha: $.props.headSha, page: 1 }),
      ),
    update: {
      LoadedArtifacts: ($, { page, artifacts }) =>
        page === $.model.page ? $.evolve({ artifacts, error: null, loading: false }) : $.model,
      FailedArtifacts: ($, { page, message }) =>
        page === $.model.page ? $.evolve({ error: message, loading: false }) : $.model,
      LoadedHtml: ($, { key, html }) =>
        $.evolve({
          html: (all) => ({ ...all, [key]: { html, preview: all[key]?.preview ?? false } }),
        }),
      FailedHtml: ($, { key, message }) =>
        $.evolve({
          html: (all) => ({ ...all, [key]: { error: message, preview: false } }),
        }),
      // apps/web: Refresh from the host reads the shown page again.
      ReceivedRefresh: ($, { token }) =>
        token === $.model.appliedRefresh
          ? $.model
          : $.evolve({ appliedRefresh: token, loading: true }).run(
              LoadArtifacts.make({
                reference: $.props.reference,
                headSha: $.props.headSha,
                page: $.model.page,
              }),
            ),
      PressedPage: ($, { page }) =>
        $.evolve({ page, expanded: null, artifacts: null, error: null, loading: true }).run(
          LoadArtifacts.make({ reference: $.props.reference, headSha: $.props.headSha, page }),
        ),
      ToggledItem: ($, { number }) => {
        if ($.model.expanded === number) return $.evolve({ expanded: null });
        const item = $.model.artifacts?.items.find((entry) => entry.number === number);
        const step = $.evolve({ expanded: number });
        const updatedAt = item?.htmlUpdatedAt;
        if (updatedAt === undefined) return step;
        const key = htmlKey({ number, updatedAt });
        return $.model.html[key]?.html !== undefined
          ? step
          : step.evolve({ html: (all) => ({ ...all, [key]: { preview: false } }) }).run(
              LoadArtifactHtml.make({
                reference: $.props.reference,
                headSha: $.props.headSha,
                page: $.model.page,
                number,
                updatedAt,
              }),
            );
      },
      ChangedHtmlMode: ($, { key, preview }) =>
        $.evolve({
          html: (all) => {
            const current = all[key];
            return current === undefined ? all : { ...all, [key]: { ...current, preview } };
          },
        }),
      PressedOpen: ($, { url }) => $.run(OpenExternal.make({ url })),
    },
    subscriptions: ({ props }) => [
      Subscription.make("refresh", props.refreshToken, (token) =>
        Stream.succeed(Message.ReceivedRefresh({ token })),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { artifacts, error } = model;
      if (artifacts === null && error === null) {
        return h.div.class("m-auto py-8").children(Spinner(h, { tone: "muted", size: 20 }));
      }
      if (error === null && artifacts?.items.length === 0 && model.page === 1) {
        return Empty(h, {
          size: "compact",
          icon: LucideIcon(h, PackageOpen, { size: 16 }),
          title: m(msg("No artifacts for this revision")),
        });
      }
      const row =
        "group flex w-full cursor-pointer items-center gap-3 rounded-md px-2 py-2.5 text-left hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";
      const label = (item: Item) => [
        LucideIcon(h, item.htmlUpdatedAt === undefined ? FileText : CodeXml, { size: 16 }).attr(
          "class",
          "size-4 shrink-0 text-muted-foreground",
        ),
        h.span
          .class("min-w-0 flex-1")
          .children(
            h.span.class("block text-sm font-medium wrap-anywhere").children(item.name),
            h.span
              .class("flex items-center gap-2 text-xs text-muted-foreground")
              .children(
                item.author === null ? null : h.span.class("truncate").children(`@${item.author}`),
                item.commitSha === null ? null : h.code.children(item.commitSha.slice(0, 7)),
              ),
          ),
      ];
      const htmlView = (item: Item, updatedAt: string) => {
        const key = htmlKey({ number: item.number, updatedAt });
        const state = model.html[key];
        const html = state?.html;
        if (html === undefined || html === null) {
          return h.div
            .class("p-3 text-sm text-muted-foreground")
            .children(
              state?.error ??
                (html === null ? m(msg("Preview unavailable")) : Spinner(h, { tone: "muted" })),
            );
        }
        const preview = state?.preview === true;
        return h.div.class("mx-2 overflow-hidden rounded-lg border").children(
          h.div.class("flex items-center justify-between border-b p-1.5").children(
            SegmentedControl(h, {
              key: `mode:${key}`,
              label: item.name,
              value: preview ? "preview" : "source",
              options: [
                { value: "source", label: m(msg("Source")) },
                { value: "preview", label: m(msg("Preview")) },
              ],
              onChange: (mode) => Message.ChangedHtmlMode({ key, preview: mode === "preview" }),
            }),
            h.span.class("px-2 font-mono text-xs text-muted-foreground").children("HTML"),
          ),
          preview
            ? h.iframe
                .key(`frame:${key}`)
                .attr("title", item.name)
                .attr("sandbox", "allow-scripts")
                .attr("referrerpolicy", "no-referrer")
                .attr("srcdoc", pullRequestArtifactDocument(html, true))
                .class("block h-[60dvh] w-full border-0 bg-white")
            : h.pre
                .class("max-h-80 overflow-auto bg-muted/30 p-3 font-mono text-xs leading-relaxed")
                .children(html),
        );
      };
      return h.div.class("flex flex-col").children(
        error === null
          ? null
          : Empty(h, {
              size: "compact",
              title: m(msg("Could not load artifacts")),
              description: error,
              children: [
                Button(h, {
                  variant: "outline",
                  size: "xs",
                  disabled: model.loading,
                  onPress: Message.PressedPage({ page: model.page }),
                }).children(m(msg("Retry"))),
              ],
            }),
        (artifacts?.items ?? []).map((item) => {
          const url = `${h.props.url}/${item.number}`;
          const expandable = item.markdown !== null || item.htmlUpdatedAt !== undefined;
          const open = expandable && model.expanded === item.number;
          return h.section
            .key(`artifact:${item.number}`)
            .class("border-b border-border/60 py-1")
            .children(
              expandable
                ? h.button
                    .attr("type", "button")
                    .attr("aria-expanded", open ? "true" : "false")
                    .class(row)
                    .on("click", Message.ToggledItem({ number: item.number }))
                    .children(
                      ...label(item),
                      LucideIcon(h, ChevronRight, { size: 16 }).attr(
                        "class",
                        "size-4 shrink-0 text-muted-foreground group-aria-expanded:rotate-90",
                      ),
                    )
                : null,
              open && item.markdown !== null
                ? h.div.class("p-2").children(
                    PullRequestMarkdown(h, {
                      key: `markdown:${item.number}`,
                      markdown: item.markdown,
                      theme: h.props.theme,
                      detail: h.props.detail,
                      environmentId: h.props.reference.environmentId,
                      m,
                    }),
                  )
                : null,
              open && item.htmlUpdatedAt !== undefined ? htmlView(item, item.htmlUpdatedAt) : null,
              open || !expandable
                ? h.a
                    .attr("href", url)
                    .attr("target", "_blank")
                    .attr("rel", "noopener noreferrer")
                    .class(
                      expandable
                        ? "inline-flex items-center gap-1 p-2 text-xs text-muted-foreground hover:text-foreground"
                        : row,
                    )
                    .on("click", Message.PressedOpen({ url }), { preventDefault: true })
                    .children(
                      ...(expandable ? [h.props.openLabel] : label(item)),
                      LucideIcon(h, ExternalLink, { size: 14 }).attr(
                        "class",
                        "size-3.5 shrink-0 text-muted-foreground",
                      ),
                    )
                : null,
            );
        }),
        model.page > 1 || artifacts?.hasNextPage === true
          ? h.div.class("flex justify-between py-3").children(
              Button(h, {
                variant: "outline",
                size: "xs",
                disabled: model.page === 1,
                onPress: Message.PressedPage({ page: model.page - 1 }),
              }).children(m(msg("Previous"))),
              Button(h, {
                variant: "outline",
                size: "xs",
                disabled: artifacts?.hasNextPage !== true,
                onPress: Message.PressedPage({ page: model.page + 1 }),
              }).children(m(msg("Next"))),
            )
          : null,
      );
    },
  })
  .pipe(Component.provide([LoadArtifacts.layer, LoadArtifactHtml.layer]));
