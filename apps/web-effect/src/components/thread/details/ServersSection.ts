import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { allowsPreviewTunnel } from "@t3tools/contracts/managedPolicy";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ServerConfig as ServerConfigSchema } from "@t3tools/contracts/server";
import { DesktopPortForwardSchema } from "@t3tools/contracts/ipc";
import { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part as gtPart } from "gt-i18n";
import { Cable, Globe, Square } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import * as PreviewApi from "../../../services/PreviewApi.ts";
import { LivePreviewServers } from "../../../queries/LivePreviewServers.ts";
import { LiveServerConfig } from "../../../queries/LiveServerConfig.ts";
import { LucideIcon, PlainButton, Spinner, Tooltip } from "../../../ui/index.ts";
import { OpenExternal } from "../../pullRequest/listShared.ts";
import * as PortForwards from "../../../services/desktop/PortForwards.ts";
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
  ReceivedForwardsPorts: { forwardsPorts: Schema.Boolean },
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

/** The servers this thread's terminals and agent started; the last list while the stream is down. */
const serversOf = (
  result: AsyncResult.AsyncResult<
    ReadonlyArray<DiscoveredLocalServer>,
    PreviewApi.PreviewRequestError
  >,
  threadId: ThreadId,
) =>
  Option.getOrElse(AsyncResult.value(result), () => []).filter(
    (server) => server.terminal?.threadId === threadId || server.agent?.threadId === threadId,
  );

/** Ports forward when the desktop can reach the environment and its policy allows tunnels. */
const forwardableOf = (
  model: { readonly forwardsPorts: boolean },
  config: AsyncResult.AsyncResult<ServerConfigSchema, never>,
) =>
  model.forwardsPorts &&
  Option.exists(AsyncResult.value(config), (value) => allowsPreviewTunnel(value));

/** Hidden while none run, as apps/web's. */
export const ServersSection = Html.component({
  name: "ThreadDetailsServers",
  props: Schema.Struct({ threadId: ThreadId, environmentId: EnvironmentId }),
  model: Schema.Struct({
    stopping: Schema.NullOr(Schema.String),
    visibleCount: Schema.Number,
    /** The desktop forwards this remote environment's ports to this machine. */
    forwardsPorts: Schema.Boolean,
    forwards: Schema.Array(DesktopPortForwardSchema),
    forwarding: Schema.NullOr(Schema.Number),
  }),
  message: ServersSectionMessage,
  events: ServersSectionEvents,
  reads: { i18n: I18n },
  queries: {
    servers: {
      query: LivePreviewServers,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
  },
})
  .make({
    init: () => ({
      stopping: null,
      visibleCount: SERVER_PAGE_COUNT,
      forwardsPorts: false,
      forwards: [],
      forwarding: null,
    }),
    update: {
      ReceivedForwardsPorts: ($, { forwardsPorts }) => $.evolve({ forwardsPorts }),
      ReceivedForwards: ($, { forwards }) => $.evolve({ forwards }),
      // Like links: modified clicks go to the system browser, which reaches another
      // environment's localhost only through a forward.
      PressedServer: ($, { url, port, external }) =>
        !external
          ? $.run(OpenServer.make({ threadId: $.props.threadId, url }))
          : forwardableOf($.model, $.queries.config)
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
        const m = messagesFor($.reads.i18n.locale);
        const why =
          reason === "same-machine"
            ? m(
                msg`This environment runs on this computer, so localhost:${{ port }} already reaches it.`,
              )
            : reason === "unreachable"
              ? m(msg("This environment can't be reached right now. Try again once it reconnects."))
              : detail;
        return $.evolve({ forwarding: null }).emit(
          ServersSectionEvents.FailedAction({
            message: `${m(msg`Could not forward port ${{ port }}`)}: ${why}`,
          }),
        );
      },
      PressedStop: ($, { pid, port }) =>
        $.model.stopping !== null
          ? $
          : $.evolve({ stopping: `${pid}:${port}` }).run(StopServer.make({ pid, port })),
      PressedMore: ($) => {
        const hidden = serversOf($.queries.servers, $.props.threadId).length - $.model.visibleCount;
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
        `servers-forwardable:${props.environmentId}`,
        Stream.fromEffect(
          Effect.flatMap(PortForwards.PortForwards, (portForwards) =>
            portForwards.forwardable(props.environmentId),
          ).pipe(
            Effect.map((forwardsPorts) =>
              ServersSectionMessage.ReceivedForwardsPorts({ forwardsPorts }),
            ),
          ),
        ),
      ),
    ],
    view: (h, state) => {
      const servers = serversOf(h.queries.servers, h.props.threadId);
      if (servers.length === 0) return h.div.class("hidden");
      const config = Option.getOrNull(AsyncResult.value(h.queries.config));
      const model = {
        ...state,
        servers,
        canStop: config?.environment.capabilities.localServerStop === true,
        forwardable: forwardableOf(state, h.queries.config),
      };
      const m = messagesFor(h.reads.i18n.locale);
      const external = isMacPlatform(navigator.platform) ? "⌘-click" : "Ctrl-click";
      const hidden = Math.max(0, model.servers.length - model.visibleCount);
      return h.section
        .attr("aria-labelledby", "thread-details-servers-heading")
        .class(SECTION, SECTION_RULE)
        .children(
          sectionHeading(
            h,
            "thread-details-servers-heading",
            m(msg({ context: "thread details section: running dev servers" })`Servers`),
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
                      msg({
                        context: "a remote dev server reachable on this machine's port",
                      })`Forwarded to :${{ port: forward.localPort }}`,
                    )
                  : null,
                server.terminal === null
                  ? m(msg({ context: "who started a dev server" })`Agent`)
                  : m(msg({ context: "who started a dev server" })`Terminal`),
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
                      msg`Open in the browser panel. ${{ externalClickLabel: external }} for your browser.`,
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
                                ? m(msg`Stop forwarding localhost:${{ port: server.port }}`)
                                : m(
                                    msg`Forward localhost:${{ port: server.port }} to this machine`,
                                  ),
                            )
                            .attr(
                              "title",
                              forward
                                ? m(
                                    msg`Forwarded to localhost:${{ port: forward.localPort }} on this machine. Click to stop.`,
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
                            .attr("aria-label", m(msg`Stop localhost:${{ port: server.port }}`))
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
                      msg`${plural({ count: Math.min(hidden, SERVER_PAGE_COUNT) }, { one: gtPart`Show ${{ count: Math.min(hidden, SERVER_PAGE_COUNT) }} more`, other: gtPart`Show ${{ count: Math.min(hidden, SERVER_PAGE_COUNT) }} more` })}`,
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
