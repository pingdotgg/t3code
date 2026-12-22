import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { AsyncResult } from "effect/reactivity";
import { Html } from "effect/ui/html";
import { DiscoveredLocalServer, PreviewSessionSnapshot, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { LiveClientSettings } from "../../queries/LiveClientSettings.ts";
import * as PreviewApi from "../../services/PreviewApi.ts";
import { ArrowLeft, ArrowRight, RefreshCw } from "lucide";

import { Button, LucideIcon, type LucideIconNode, Spinner, Toast } from "../../ui/index.ts";
import {
  BrowserHistoryEntry,
  browserHistoryKey,
  ImportAppsWebHistory,
  recentEntries,
  recordsHistory,
  recordVisit,
  removeVisit,
  StampVisit,
  StoredBrowserHistory,
  withAppsWebHistory,
} from "./browserHistory.ts";
import { BrowserFavicons, faviconFor } from "./browserFavicons.ts";
import { PreviewEmptyState } from "./PreviewEmptyState.ts";
import { sortPreviewServers } from "./previewServers.ts";
import { resolveAddressBar } from "./previewUrl.ts";
import { AppClock, appClockMs } from "../../lib/appClock.ts";

export const PreviewStartProps = Schema.Struct({
  threadId: ThreadId,
  /** The browser profile the new tab opens in; empty for the default. */
  profileId: Schema.String,
  /** apps/web's history project key: the project group whose browser history this tab uses. */
  historyProjectKey: Schema.optional(Schema.String),
  /** The thread's project (`env:projectId`), under which captured favicons are kept. */
  faviconProjectKey: Schema.optional(Schema.String),
  /** The host this device reaches the thread's environment at; null while not connected. */
  environmentHostname: Schema.optional(Schema.NullOr(Schema.String)),
  /** The project scripts' `previewUrl`s, whose live servers this page lists first. */
  configuredUrls: Schema.optional(Schema.Array(Schema.String)),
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
  /** The visits apps/web recorded for this history, on its first use here. */
  ImportedAppsWebHistory: { entries: Schema.Array(BrowserHistoryEntry) },
  UpdatedUrl: { value: Schema.String },
  SubmittedUrl: {},
  PressedServer: { url: Schema.String },
  PressedRemoveRecent: { url: Schema.String },
  StampedVisit: { url: Schema.String, at: Schema.Number },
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

/** apps/web's new browser tab: an address bar and the live local servers to open. */
export const PreviewStartNoDeps = Html.component({
  name: "PreviewStart",
  props: PreviewStartProps,
  model: PreviewStartModel,
  message: PreviewStartMessage,
  events: PreviewStartEvents,
  reads: {
    now: AppClock,
    i18n: I18n,
    favicons: BrowserFavicons,
    history: {
      owner: StoredBrowserHistory,
      select: (_model, props) => browserHistoryKey(props.threadId, props.historyProjectKey),
    },
  },
  queries: {
    settings: { query: LiveClientSettings, args: () => ({}), restore: false },
  },
  restore: false,
}).make({
  init: ($) =>
    $.set({ url: "", servers: [], opening: false, error: null }).run(
      ImportAppsWebHistory.make({
        key: browserHistoryKey($.props.threadId, $.props.historyProjectKey),
        threadId: $.props.threadId,
        projectKey: $.props.historyProjectKey ?? null,
      }).pipe(
        Command.map((entries) =>
          entries.length === 0
            ? Component.noop
            : PreviewStartMessage.ImportedAppsWebHistory({ entries }),
        ),
      ),
    ),
  update: {
    ImportedAppsWebHistory: ($, { entries }) =>
      $.run(
        StoredBrowserHistory.set(
          browserHistoryKey($.props.threadId, $.props.historyProjectKey),
          withAppsWebHistory($.reads.history, entries),
        ),
      ),
    UpdatedUrl: ($, { value }) => $.evolve({ url: value, error: null }),
    SubmittedUrl: ($) => {
      const result = resolveAddressBar(
        $.model.url,
        Option.getOrNull(AsyncResult.value($.queries.settings)),
      );
      if (result._tag === "Empty") return $;
      if (result._tag === "Invalid") {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "preview-address-invalid",
            variant: "error",
            title: m(msg("Could not open this address")),
            description: m(result.reason),
          }),
        );
      }
      return $.evolve({ opening: true, error: null }).run(
        OpenPreview.make({
          threadId: $.props.threadId,
          url: result.url,
          profileId: $.props.profileId,
        }),
      );
    },
    PressedServer: ($, { url }) =>
      $.evolve({ opening: true, error: null }).run(
        OpenPreview.make({ threadId: $.props.threadId, url, profileId: $.props.profileId }),
      ),
    ReceivedServers: ($, { servers }) => $.evolve({ servers }),
    PressedRemoveRecent: ($, { url }) =>
      $.run(
        StoredBrowserHistory.set(
          browserHistoryKey($.props.threadId, $.props.historyProjectKey),
          removeVisit($.reads.history, url),
        ),
      ),
    StampedVisit: ($, { url, at }) =>
      $.run(
        StoredBrowserHistory.set(
          browserHistoryKey($.props.threadId, $.props.historyProjectKey),
          recordVisit($.reads.history, url, at),
        ),
      ),
    // Incognito visits stay out of the history, as apps/web's isHistoryProfile.
    SucceededOpenPreview: ($, { snapshot }) => {
      const step = $.evolve({ opening: false }).emit(PreviewStartEvents.Opened({ snapshot }));
      const url = snapshot.navStatus._tag === "Idle" ? "" : snapshot.navStatus.url;
      return url.length === 0 || !recordsHistory(snapshot.profileId)
        ? step
        : step.run(
            StampVisit.make({ url }).pipe(
              Command.map((visit) => PreviewStartMessage.StampedVisit(visit)),
            ),
          );
    },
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
              navButton(m(msg("Refresh")), RefreshCw),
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
      PreviewEmptyState(h, {
        servers: sortPreviewServers(servers, h.props.configuredUrls ?? []),
        recents: recentEntries(h.reads.history),
        onOpen: (url) => PreviewStartMessage.PressedServer({ url }),
        onRemoveRecent: (url) => PreviewStartMessage.PressedRemoveRecent({ url }),
        now: appClockMs(h.reads.now),
        m,
        faviconFor: (url) =>
          faviconFor(
            h.reads.favicons,
            h.props.threadId,
            h.props.faviconProjectKey ?? null,
            url,
            h.props.environmentHostname ?? null,
          ),
      }),
    );
  },
});

export const PreviewStart = PreviewStartNoDeps.pipe(
  Component.provide(Layer.mergeAll(OpenPreview.layer, LiveClientSettings.layer)),
);
