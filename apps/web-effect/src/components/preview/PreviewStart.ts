import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { DiscoveredLocalServer, PreviewSessionSnapshot, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as PreviewApi from "../../services/PreviewApi.ts";
import { ArrowLeft, ArrowRight, Globe, RadioTower, RotateCw } from "lucide";

import {
  Button,
  Empty,
  LucideIcon,
  type LucideIconNode,
  PlainButton,
  Spinner,
} from "../../ui/index.ts";
import { normalizePreviewUrl } from "./previewUrl.ts";

export const PreviewStartProps = Schema.Struct({
  threadId: ThreadId,
  /** The browser profile the new tab opens in; empty for the default. */
  profileId: Schema.String,
});
export type PreviewStartProps = typeof PreviewStartProps.Type;

export const PreviewStartModel = Schema.Struct({
  url: Schema.String,
  servers: Schema.Array(DiscoveredLocalServer),
  opening: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type PreviewStartModel = typeof PreviewStartModel.Type;

export const PreviewStartMessage = UiSchema.TaggedEnum({
  UpdatedUrl: { value: Schema.String },
  SubmittedUrl: {},
  PressedServer: { url: Schema.String },
  ReceivedServers: { servers: Schema.Array(DiscoveredLocalServer) },
  SucceededOpenPreview: { snapshot: PreviewSessionSnapshot },
  FailedOpenPreview: { message: Schema.String },
});
export type PreviewStartMessage = typeof PreviewStartMessage.Type;

export const PreviewStartEvents = UiSchema.TaggedEnum({
  /** A tab the server opened; the panel replaces this new-tab page with it. */
  Opened: { snapshot: PreviewSessionSnapshot },
});
export type PreviewStartEvents = typeof PreviewStartEvents.Type;

class OpenPreview extends Command.Service<OpenPreview>()("t3/preview/OpenPreview", {
  args: { threadId: ThreadId, url: Schema.String, profileId: Schema.String },
  success: PreviewStartMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      return ({ threadId, url, profileId }) =>
        preview.open({ threadId, url, profileId }).pipe(
          Effect.match({
            onSuccess: (snapshot) => PreviewStartMessage.SucceededOpenPreview({ snapshot }),
            onFailure: (error) =>
              PreviewStartMessage.FailedOpenPreview({
                message: PreviewApi.previewErrorText(error),
              }),
          }),
        );
    }),
  );
}

const serverLabel = (server: DiscoveredLocalServer) => `${server.host}:${server.port}`;

/** apps/web's new browser tab: an address bar and the live local servers to open. */
export const PreviewStartNoDeps = Html.component({
  name: "PreviewStart",
  props: PreviewStartProps,
  model: PreviewStartModel,
  message: PreviewStartMessage,
  events: PreviewStartEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ url: "", servers: [], opening: false, error: null }),
  update: {
    UpdatedUrl: ($, { value }) => $.evolve({ url: value, error: null }),
    SubmittedUrl: ($) => {
      const url = normalizePreviewUrl($.model.url);
      return url === null
        ? $
        : $.evolve({ opening: true, error: null }).run(
            OpenPreview.make({ threadId: $.props.threadId, url, profileId: $.props.profileId }),
          );
    },
    PressedServer: ($, { url }) =>
      $.evolve({ opening: true, error: null }).run(
        OpenPreview.make({ threadId: $.props.threadId, url, profileId: $.props.profileId }),
      ),
    ReceivedServers: ($, { servers }) => $.evolve({ servers }),
    SucceededOpenPreview: ($, { snapshot }) =>
      $.evolve({ opening: false }).emit(PreviewStartEvents.Opened({ snapshot })),
    FailedOpenPreview: ($, { message }) => $.evolve({ opening: false, error: message }),
  },
  subscriptions: ({ props }) => [
    Subscription.make(
      `preview-servers-${props.threadId}`,
      Stream.unwrap(
        Effect.map(PreviewApi.PreviewApi, (preview) =>
          preview.discoveredServers.pipe(
            Stream.map((servers) => PreviewStartMessage.ReceivedServers({ servers: [...servers] })),
            Stream.catch(() => Stream.empty),
          ),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const servers = model.servers;
    const navButton = (label: string, node: LucideIconNode) =>
      Button(h, { variant: "ghost-muted", size: "icon-xs", disabled: true })
        .attr("aria-label", label)
        .children(LucideIcon(h, node, { size: 14 }).attr("class", "pointer-events-none size-3.5"));
    return h.div.class("flex min-h-0 min-w-0 flex-1 flex-col bg-background").children(
      // apps/web's browser chrome, inline in the right panel; nothing to navigate yet.
      h.form
        .class("mb-3 flex h-7 min-h-7 shrink-0 items-center gap-1 bg-background px-2")
        .on("submit", () => PreviewStartMessage.SubmittedUrl())
        .children(
          h.div
            .attr("role", "group")
            .attr("aria-label", m(msg("Navigation")))
            .class("flex items-center gap-0.5")
            .children(
              navButton(m(msg({ context: "browser navigation" })`Back`), ArrowLeft),
              navButton(m(msg({ context: "browser navigation" })`Forward`), ArrowRight),
              navButton(m(msg("Refresh")), RotateCw),
            ),
          h.div
            .attr("role", "group")
            .class(
              "relative inline-flex h-7 min-w-0 flex-1 items-center rounded-(--control-radius) border border-transparent bg-transparent text-foreground transition-shadow hover:bg-muted/40 has-[input:focus-visible]:border-ring has-[input:focus-visible]:bg-background has-[input:focus-visible]:ring-[3px] has-[input:focus-visible]:ring-ring/24 has-[input:focus-visible]:ring-inset",
            )
            .children(
              model.opening ? h.span.class("ps-2").children(Spinner(h, { size: 12 })) : null,
              h.input
                .attr("type", "text")
                .attr("aria-label", m(msg("Search or enter URL")))
                .attr("placeholder", m(msg("Search or enter URL")))
                .attr("data-workspace-focus-default", "")
                .attr("spellcheck", "false")
                .class(
                  "h-6.5 w-full min-w-0 rounded-[inherit] bg-transparent px-[calc(--spacing(2.5)-1px)] text-sm leading-6.5 outline-none placeholder:text-placeholder",
                )
                .value(model.url)
                .on("input", ({ value }) => PreviewStartMessage.UpdatedUrl({ value })),
            ),
        ),
      model.error !== null
        ? h.div
            .attr("role", "alert")
            .class("bg-error-surface px-3 py-1.5 text-[11px] text-error")
            .children(model.error)
        : null,
      servers.length === 0
        ? Empty(h, {
            icon: LucideIcon(h, Globe, { size: 18 }).attr(
              "class",
              "pointer-events-none size-4.5 text-muted-foreground",
            ),
            title: m(msg("No preview yet")),
            description: m(
              msg(
                "Type a URL above, or run a dev script. Local servers this thread starts will show up here automatically.",
              ),
            ),
          })
        : LocalServers(h, {
            servers,
            onOpen: (url) => PreviewStartMessage.PressedServer({ url }),
            m,
          }),
    );
  },
});

/** apps/web's PreviewEmptyState list: the live local servers a blank tab can open. */
export const LocalServers = <M>(
  h: Html.H<M>,
  options: {
    readonly servers: ReadonlyArray<DiscoveredLocalServer>;
    readonly onOpen: (url: string) => M;
    readonly m: Messages;
  },
) =>
  h.div.class("scrollbar-gutter-both flex h-full min-h-0 overflow-y-auto px-5 py-8").children(
    h.div.class("mx-auto flex w-full max-w-xl flex-col gap-6").children(
      h.div.class("flex flex-col gap-3").children(
        h.div
          .class("flex items-center gap-2 text-sm text-muted-foreground")
          .children(
            LucideIcon(h, RadioTower, { size: 16 }).attr(
              "class",
              "pointer-events-none size-4 shrink-0",
            ),
            h.h2.class("font-medium").children(options.m(msg("Local servers"))),
          ),
        // apps/web's DiscoveryList of PreviewLocalServerCard rows.
        h.div
          .attr("role", "list")
          .class(
            "flex flex-col divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-background",
          )
          .children(
            options.servers.map((server) =>
              PlainButton(h, {
                onPress: options.onOpen(server.url),
              })
                .key(serverLabel(server))
                .attr("role", "listitem")
                .attr("aria-label", serverLabel(server))
                .class(
                  "group flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                )
                .children(
                  browserMockup(h),
                  h.div
                    .class("flex min-w-0 flex-1 flex-col")
                    .children(
                      h.span
                        .class("truncate text-sm font-medium text-foreground")
                        .children(
                          server.processName ||
                            options.m(
                              msg({ context: "a local server is listening on a port" })`Listening`,
                            ),
                        ),
                      h.span
                        .class("truncate text-xs text-muted-foreground")
                        .children(serverLabel(server)),
                    ),
                ),
            ),
          ),
        h.p
          .class("px-1 text-xs text-muted-foreground")
          .children(options.m(msg("Select a live local server to open it in this browser tab."))),
      ),
    ),
  );

/** apps/web's BrowserMockup, the favicon stand-in for a page that has none yet. */
const browserMockup = <M>(h: Html.H<M>) =>
  h.div
    .attr("aria-hidden", "true")
    .class(
      "relative flex size-7 shrink-0 flex-col gap-0.5 overflow-hidden rounded-sm border border-border/60 bg-card p-1 shadow-xs/5",
    )
    .children(
      h.div
        .class("flex gap-0.5")
        .children(
          h.span.class("size-[3px] rounded-full bg-destructive/80"),
          h.span.class("size-[3px] rounded-full bg-warning/80"),
          h.span.class("size-[3px] rounded-full bg-success/80"),
        ),
      h.div
        .class("mt-[1px] flex flex-1 flex-col gap-0.5")
        .children(
          h.span.class("h-[2px] w-full rounded-full bg-muted-foreground/30"),
          h.span.class("h-[2px] w-3/5 rounded-full bg-muted-foreground/20"),
        ),
    );

export const PreviewStart = PreviewStartNoDeps.pipe(Component.provide(OpenPreview.layer));
