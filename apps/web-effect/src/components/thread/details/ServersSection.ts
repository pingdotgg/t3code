import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  allowsPreviewTunnel,
  DesktopPortForwardSchema,
  DiscoveredLocalServer,
  ThreadId,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import { Cable, Globe, Square } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as PreviewApi from "../../../services/PreviewApi.ts";
import * as ServerConfig from "../../../services/ServerConfig.ts";
import { LucideIcon, PlainButton, Spinner, Tooltip } from "../../../ui/index.ts";
import { OpenExternal } from "../../pullRequest/listShared.ts";
import * as PortForwards from "../../desktop/preview/PortForwards.ts";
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

const SERVER_PAGE_COUNT = 4;
const serverKey = (server: DiscoveredLocalServer) => `${server.pid}:${server.port}`;

const ServersSectionMessage = UiSchema.TaggedEnum({
  ReceivedServers: { servers: Schema.Array(DiscoveredLocalServer) },
  ReceivedCanStop: { canStop: Schema.Boolean },
  ReceivedForwardable: { forwardable: Schema.Boolean },
  ReceivedForwards: { forwards: Schema.Array(DesktopPortForwardSchema) },
  PressedServer: { url: Schema.String, port: Schema.Number, external: Schema.Boolean },
  PressedForward: { port: Schema.Number, forwarded: Schema.Boolean },
  SettledForward: {},
  FailedForward: {
    port: Schema.Number,
    reason: Schema.Literals(["same-machine", "unreachable", "failed"]),
    detail: Schema.String,
  },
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

/** Forwards or stops forwarding a port; with `openUrl`, opens the forwarded address in the system browser. */
class ToggleForward extends Command.Service<ToggleForward>()("t3/thread/details/ToggleForward", {
  args: { port: Schema.Number, forwarded: Schema.Boolean, openUrl: Schema.NullOr(Schema.String) },
  success: ServersSectionMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const preview = yield* PreviewApi.PreviewApi;
      const portForwards = yield* PortForwards.PortForwards;
      return ({ port, forwarded, openUrl }) =>
        Effect.gen(function* () {
          const environmentId = yield* preview.environmentId;
          if (forwarded) {
            yield* portForwards.stop(environmentId, port);
            return;
          }
          const forward = yield* portForwards.forward(environmentId, port);
          if (openUrl !== null && typeof window !== "undefined") {
            window.open(
              PortForwards.forwardedUrl(forward, openUrl),
              "_blank",
              "noopener,noreferrer",
            );
          }
        }).pipe(
          Effect.match({
            onSuccess: () => ServersSectionMessage.SettledForward(),
            onFailure: (error) =>
              ServersSectionMessage.FailedForward({
                port: error.port,
                reason: error.reason,
                detail: error.detail,
              }),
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
    /** The desktop forwards this remote environment's ports to this machine. */
    forwardable: Schema.Boolean,
    forwards: Schema.Array(DesktopPortForwardSchema),
    forwarding: Schema.NullOr(Schema.Number),
  }),
  message: ServersSectionMessage,
  events: ServersSectionEvents,
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: () => ({
      servers: [],
      canStop: false,
      stopping: null,
      visibleCount: SERVER_PAGE_COUNT,
      forwardable: false,
      forwards: [],
      forwarding: null,
    }),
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
      ReceivedForwardable: ($, { forwardable }) => $.evolve({ forwardable }),
      ReceivedForwards: ($, { forwards }) => $.evolve({ forwards }),
      // Like links: modified clicks go to the system browser, which reaches another
      // environment's localhost only through a forward.
      PressedServer: ($, { url, port, external }) =>
        !external
          ? $.run(OpenServer.make({ threadId: $.props.threadId, url }))
          : $.model.forwardable
            ? $.evolve({ forwarding: port }).run(
                ToggleForward.make({ port, forwarded: false, openUrl: url }),
              )
            : $.run(OpenExternal.make({ url })),
      PressedForward: ($, { port, forwarded }) =>
        $.model.forwarding !== null
          ? $
          : $.evolve({ forwarding: port }).run(
              ToggleForward.make({ port, forwarded, openUrl: null }),
            ),
      SettledForward: ($) => $.evolve({ forwarding: null }),
      FailedForward: ($, { port, reason, detail }) => {
        const m = messagesFor($.reads.i18n?.locale);
        const why =
          reason === "same-machine"
            ? m(
                msg(
                  "This environment runs on this computer, so localhost:{port} already reaches it.",
                  { port },
                ),
              )
            : reason === "unreachable"
              ? m(msg("This environment can't be reached right now. Try again once it reconnects."))
              : detail;
        return $.evolve({ forwarding: null }).emit(
          ServersSectionEvents.FailedAction({
            message: `${m(msg("Could not forward port {port}", { port }))}: ${why}`,
          }),
        );
      },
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
        "servers-forwards",
        Stream.unwrap(
          Effect.map(PortForwards.PortForwards, (portForwards) =>
            portForwards.forwards.pipe(
              Stream.map((forwards) => ServersSectionMessage.ReceivedForwards({ forwards })),
            ),
          ),
        ),
      ),
      Subscription.make(
        "servers-forwardable",
        Stream.unwrap(
          Effect.gen(function* () {
            const preview = yield* PreviewApi.PreviewApi;
            const portForwards = yield* PortForwards.PortForwards;
            const server = yield* ServerConfig.ServerConfig;
            if (!(yield* portForwards.forwardable(yield* preview.environmentId))) {
              return Stream.succeed(
                ServersSectionMessage.ReceivedForwardable({ forwardable: false }),
              );
            }
            return server.config.pipe(
              ServerConfig.selectConfig(["settings", "managedPolicy"], (config) =>
                ServersSectionMessage.ReceivedForwardable({
                  forwardable: allowsPreviewTunnel(config),
                }),
              ),
            );
          }),
        ).pipe(Stream.catch(() => Stream.empty)),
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
              const forward = model.forwards.find(
                (candidate) => candidate.remotePort === server.port,
              );
              const actionCount = Number(stoppable) + Number(model.forwardable);
              const detail = [
                // First, so the narrow panel truncates the less useful parts.
                forward
                  ? m(
                      msg("Forwarded to :{port}", {
                        $context: "a remote dev server reachable on this machine's port",
                        port: forward.localPort,
                      }),
                    )
                  : null,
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
                            port: server.port,
                            external: meta || ctrl,
                          }),
                        )
                        .children(
                          LucideIcon(h, Globe, { size: 16 }).attr("class", ICON_CLASS),
                          h.span
                            .class(
                              "flex min-w-0 flex-1 flex-col gap-0.5",
                              actionCount === 1 && "pe-6",
                              actionCount === 2 && "pe-12",
                            )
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
                  actionCount > 0 &&
                    h.div
                      .class(
                        "absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5",
                        // A forward stays visible: it holds a port on this machine.
                        !forward && HOVER_REVEAL,
                      )
                      .children(
                        model.forwardable &&
                          PlainButton(h, {
                            onPress: ServersSectionMessage.PressedForward({
                              port: server.port,
                              forwarded: forward !== undefined,
                            }),
                          })
                            .attr("aria-pressed", forward !== undefined ? "true" : "false")
                            .attr(
                              "aria-label",
                              forward
                                ? m(msg("Stop forwarding localhost:{port}", { port: server.port }))
                                : m(
                                    msg("Forward localhost:{port} to this machine", {
                                      port: server.port,
                                    }),
                                  ),
                            )
                            .attr(
                              "title",
                              forward
                                ? m(
                                    msg(
                                      "Forwarded to localhost:{port} on this machine. Click to stop.",
                                      { port: forward.localPort },
                                    ),
                                  )
                                : m(msg("Forward to this machine, for any app here")),
                            )
                            .attr("disabled", model.forwarding !== null ? "" : undefined)
                            .class(ICON_ACTION)
                            .children(
                              model.forwarding === server.port
                                ? Spinner(h, { size: 12 })
                                : LucideIcon(h, Cable, { size: 14 }).attr(
                                    "class",
                                    forward ? "size-3.5 text-primary" : "size-3.5",
                                  ),
                            ),
                        stoppable &&
                          pid !== null &&
                          PlainButton(h, {
                            onPress: ServersSectionMessage.PressedStop({ pid, port: server.port }),
                          })
                            .attr(
                              "aria-label",
                              m(msg("Stop localhost:{port}", { port: server.port })),
                            )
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
  .pipe(
    Component.provide(OpenServer.layer),
    Component.provide(StopServer.layer),
    Component.provide(ToggleForward.layer),
  );
