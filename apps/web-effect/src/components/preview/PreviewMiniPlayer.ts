import { ThreadId } from "@t3tools/contracts";
import { Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Icons } from "../Icons.ts";
import { closedTooltip, IconButton, OpenTooltip, type Tips } from "../panel/chrome.ts";
import { PanelIcons } from "../panel/panelIcons.ts";
import { ServerBrowserEvent, StreamServerBrowser } from "./serverBrowser.ts";

export const PreviewMiniPlayerProps = Schema.Struct({
  threadId: ThreadId,
  tabId: Schema.String,
  title: Schema.String,
});
export type PreviewMiniPlayerProps = typeof PreviewMiniPlayerProps.Type;

export const PreviewMiniPlayerMessage = UiSchema.TaggedEnum({
  PressedClose: {},
  PressedExpand: {},
  ReportedBrowser: { event: ServerBrowserEvent },
  RequestedOpenTooltip: { id: Schema.String },
  RequestedCloseTooltip: { id: Schema.String },
});
export type PreviewMiniPlayerMessage = typeof PreviewMiniPlayerMessage.Type;

export const PreviewMiniPlayerEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  /** Moves the tab back into the right panel. */
  RequestedExpand: { tabId: Schema.String },
});
export type PreviewMiniPlayerEvents = typeof PreviewMiniPlayerEvents.Type;

/**
 * apps/web's floating preview over the chat, for a server-hosted tab: the same stream as the
 * panel's browser tab, watched without taking control. The thread view places it.
 */
export const PreviewMiniPlayer = Html.component({
  name: "PreviewMiniPlayer",
  props: PreviewMiniPlayerProps,
  model: Schema.Struct({ tooltip: OpenTooltip }),
  message: PreviewMiniPlayerMessage,
  events: PreviewMiniPlayerEvents,
  reads: { i18n: I18n },
  restore: false,
}).make({
  init: () => ({ tooltip: null }),
  update: {
    PressedClose: ($) => $.emit(PreviewMiniPlayerEvents.RequestedClose()),
    PressedExpand: ($) => $.emit(PreviewMiniPlayerEvents.RequestedExpand({ tabId: $.props.tabId })),
    ReportedBrowser: ($) => $.model,
    RequestedOpenTooltip: ($, { id }) => $.evolve({ tooltip: id }),
    RequestedCloseTooltip: ($, { id }) => $.evolve({ tooltip: closedTooltip($.model.tooltip, id) }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const tips: Tips<PreviewMiniPlayerMessage> = {
      openId: model.tooltip,
      onOpen: (id) => PreviewMiniPlayerMessage.RequestedOpenTooltip({ id }),
      onClose: (id) => PreviewMiniPlayerMessage.RequestedCloseTooltip({ id }),
    };
    return h.section
      .attr("aria-label", h.props.title || m(msg("Browser")))
      .class(
        "pointer-events-auto absolute right-4 bottom-4 z-30 flex h-56 w-80 max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-lg",
      )
      .children(
        h.div.class("flex h-8 shrink-0 items-center gap-1 border-b border-border px-2").children(
          PanelIcons.globe(h, 12),
          h.span
            .class("min-w-0 flex-1 truncate text-xs text-muted-foreground")
            .children(h.props.title),
          IconButton(h, tips, {
            id: "expand",
            label: m(msg("Open preview in right panel")),
            tooltip: m(msg("Open in right panel")),
            onPress: PreviewMiniPlayerMessage.PressedExpand(),
            size: "icon-micro",
            children: PanelIcons.maximize(h, 11),
          }),
          IconButton(h, tips, {
            id: "close",
            label: m(msg("Close floating preview")),
            onPress: PreviewMiniPlayerMessage.PressedClose(),
            size: "icon-micro",
            children: Icons.x(h, 11),
          }),
        ),
        h.div
          .key(`mini:${h.props.tabId}`)
          .class("relative min-h-0 flex-1 bg-background")
          .onMount(
            StreamServerBrowser({
              threadId: h.props.threadId,
              tabId: h.props.tabId,
              command: { id: 0, action: null },
              inputLabel: m(msg("Browser page")),
            }).pipe(Mount.map((event) => PreviewMiniPlayerMessage.ReportedBrowser({ event }))),
          ),
      );
  },
});
