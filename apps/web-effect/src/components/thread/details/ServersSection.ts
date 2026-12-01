import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { DiscoveredLocalServer, ThreadId } from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { Globe, Square } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as PreviewApi from "../../../services/PreviewApi.ts";
import * as ServerConfig from "../../../services/ServerConfig.ts";
import { LucideIcon, PlainButton, Spinner, Tooltip } from "../../../ui/index.ts";
import { OpenExternal } from "../../pullRequest/listShared.ts";
import {
  HOVER_REVEAL,
  ICON_ACTION,
  ICON_CLASS,
  moreIcon,
  ROW,
  SECTION,
  SECTION_RULE,
  sectionHeading,
  TONE_MUTED,
} from "../detailsStyles.ts";

// apps/web ThreadServersPanel: the local servers the thread's terminals and agent started.
// Port forwarding is desktop-only in apps/web and has no counterpart here.

const SERVER_PAGE_COUNT = 4;
const serverKey = (server: DiscoveredLocalServer) => `${server.pid}:${server.port}`;

const ServersSectionMessage = UiSchema.TaggedEnum({
  ReceivedServers: { servers: Schema.Array(DiscoveredLocalServer) },
  ReceivedCanStop: { canStop: Schema.Boolean },
  PressedServer: { url: Schema.String, external: Schema.Boolean },
  PressedStop: { pid: Schema.Number, port: Schema.Number },
  PressedMore: {},
  OpenedPreview: { tabId: Schema.String },
  Settled: {},
  Failed: { message: Schema.String },
});
type ServersSectionMessage = typeof ServersSectionMessage.Type;

export const ServersSectionEvents = UiSchema.TaggedEnum({
  /** The server opened in a browser tab of this thread; the right panel shows it. */
  RequestedShowPreview: { tabId: Schema.String },
  FailedAction: { message: Schema.String },
});

class OpenServer extends Command.Service<OpenServer>()("t3/thread/details/OpenServer", {
  args: { threadId: ThreadId, url: Schema.String },
  success: ServersSectionMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      return ({ threadId, url }) =>
        preview.open({ threadId, url }).pipe(
          Effect.match({
            onSuccess: (snapshot) => ServersSectionMessage.OpenedPreview({ tabId: snapshot.tabId }),
            onFailure: (error) =>
              ServersSectionMessage.Failed({ message: PreviewApi.previewErrorText(error) }),
          }),
        );
    }),
  );
}

class StopServer extends Command.Service<StopServer>()("t3/thread/details/StopServer", {
  args: { pid: Schema.Number, port: Schema.Number },
  success: ServersSectionMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      return ({ pid, port }) =>
        preview.stopLocalServer({ pid, port }).pipe(
          Effect.match({
            onSuccess: () => ServersSectionMessage.Settled(),
            onFailure: (error) =>
              ServersSectionMessage.Failed({ message: PreviewApi.previewErrorText(error) }),
          }),
        );
    }),
  );
}

/** Hidden while none run, as apps/web's. */
export const ServersSection = Html.component({
  name: "ThreadDetailsServers",
  props: Schema.Struct({ threadId: ThreadId }),
  model: Schema.Struct({
    servers: Schema.Array(DiscoveredLocalServer),
    canStop: Schema.Boolean,
    stopping: Schema.NullOr(Schema.String),
    visibleCount: Schema.Number,
  }),
  message: ServersSectionMessage,
  events: ServersSectionEvents,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: () => ({ servers: [], canStop: false, stopping: null, visibleCount: SERVER_PAGE_COUNT }),
    update: {
      ReceivedServers: ($, { servers }) =>
        $.evolve({
          servers: servers.filter(
            (server) =>
              server.terminal?.threadId === $.props.threadId ||
              server.agent?.threadId === $.props.threadId,
          ),
        }),
      ReceivedCanStop: ($, { canStop }) => $.evolve({ canStop }),
      // Like links: modified clicks go to the system browser.
      PressedServer: ($, { url, external }) =>
        external
          ? $.run(OpenExternal.make({ url }))
          : $.run(OpenServer.make({ threadId: $.props.threadId, url })),
      PressedStop: ($, { pid, port }) =>
        $.model.stopping !== null
          ? $
          : $.evolve({ stopping: `${pid}:${port}` }).run(StopServer.make({ pid, port })),
      PressedMore: ($) => {
        const hidden = $.model.servers.length - $.model.visibleCount;
        return $.evolve({
          visibleCount: hidden > 0 ? $.model.visibleCount + SERVER_PAGE_COUNT : SERVER_PAGE_COUNT,
        });
      },
      OpenedPreview: ($, { tabId }) => $.emit(ServersSectionEvents.RequestedShowPreview({ tabId })),
      Settled: ($) => $.evolve({ stopping: null }),
      // The server's own reason, as the card's other failures show it.
      Failed: ($, { message }) =>
        $.evolve({ stopping: null }).emit(ServersSectionEvents.FailedAction({ message })),
    },
    subscriptions: ({ props }) => [
      Subscription.make(
        `servers-${props.threadId}`,
        Stream.unwrap(
          Effect.map(PreviewApi.PreviewApi, (preview) =>
            preview.discoveredServers.pipe(
              Stream.map((servers) => ServersSectionMessage.ReceivedServers({ servers })),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
      Subscription.make(
        "servers-can-stop",
        Stream.unwrap(
          Effect.map(ServerConfig.ServerConfig, (server) =>
            server.config.pipe(
              ServerConfig.selectConfig(["environment"], (config) =>
                ServersSectionMessage.ReceivedCanStop({
                  canStop: config.environment.capabilities.localServerStop === true,
                }),
              ),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      if (model.servers.length === 0) return h.div.class("hidden");
      const m = messagesFor(h.reads.i18n?.locale);
      const external = isMacPlatform(navigator.platform) ? "⌘-click" : "Ctrl-click";
      const hidden = Math.max(0, model.servers.length - model.visibleCount);
      return h.section
        .attr("aria-labelledby", "thread-details-servers-heading")
        .class(SECTION, SECTION_RULE)
        .children(
          sectionHeading(
            h,
            "thread-details-servers-heading",
            m(msg("Servers", { $context: "thread details section: running dev servers" })),
          ),
          h.ul.class("m-0 list-none p-0").children(
            model.servers.slice(0, model.visibleCount).map((server) => {
              const key = serverKey(server);
              const stoppable = model.canStop && server.pid !== null;
              const pid = server.pid;
              const detail = [
                server.terminal === null
                  ? m(msg("Agent", { $context: "who started a dev server" }))
                  : m(msg("Terminal", { $context: "who started a dev server" })),
                server.processName,
              ]
                .filter(Boolean)
                .join(" · ");
              return h.li
                .key(key)
                .class("group relative flex items-center rounded-lg")
                .children(
                  Tooltip.Trigger(h, {
                    key: `server-${key}`,
                    label: m(
                      msg("Open in the browser panel. {externalClickLabel} for your browser.", {
                        externalClickLabel: external,
                      }),
                    ),
                    render: (trigger) =>
                      trigger(h.button)
                        .attr("type", "button")
                        .class(ROW, "h-auto min-h-8 py-1.5")
                        .on("click", ({ meta, ctrl }) =>
                          ServersSectionMessage.PressedServer({
                            url: server.url,
                            external: meta || ctrl,
                          }),
                        )
                        .children(
                          LucideIcon(h, Globe, { size: 16 }).attr("class", ICON_CLASS),
                          h.span
                            .class("flex min-w-0 flex-1 flex-col gap-0.5", stoppable && "pe-6")
                            .children(
                              h.span
                                .class("truncate text-sm font-medium leading-4 text-foreground/85")
                                .children(`localhost:${server.port}`),
                              h.span
                                .class(
                                  "truncate text-2xs font-normal leading-4 text-muted-foreground",
                                )
                                .children(detail),
                            ),
                        ),
                  }),
                  stoppable &&
                    pid !== null &&
                    h.div.class("absolute right-1 top-1/2 -translate-y-1/2", HOVER_REVEAL).children(
                      PlainButton(h, {
                        onPress: ServersSectionMessage.PressedStop({ pid, port: server.port }),
                      })
                        .attr("aria-label", m(msg("Stop localhost:{port}", { port: server.port })))
                        .attr("title", m(msg("Stop server")))
                        .attr("disabled", model.stopping !== null ? "" : undefined)
                        .class(ICON_ACTION, "text-destructive")
                        .children(
                          model.stopping === key
                            ? Spinner(h, { size: 12 })
                            : LucideIcon(h, Square, { size: 12 }).attr(
                                "class",
                                "size-3 fill-current",
                              ),
                        ),
                    ),
                );
            }),
          ),
          model.servers.length > SERVER_PAGE_COUNT &&
            PlainButton(h, { onPress: ServersSectionMessage.PressedMore() })
              .class(ROW, TONE_MUTED, "w-full active:scale-100")
              .children(
                moreIcon(h, hidden === 0),
                hidden > 0
                  ? m(
                      msg("Show {remaining} more", {
                        remaining: Math.min(hidden, SERVER_PAGE_COUNT),
                      }),
                    )
                  : m(msg("Show less")),
              ),
        );
    },
  })
  .pipe(Component.provide(OpenServer.layer), Component.provide(StopServer.layer));
