import { formatRelativeElapsed } from "@t3tools/client-runtime/relative-time";
import { textDirection } from "@t3tools/shared/textDirection";
import type { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Globe, History, RadioTower, X } from "lucide";

import { Empty, LucideIcon, type LucideIconNode, PlainButton } from "../../ui/index.ts";
import type { BrowserHistoryEntry } from "./browserHistory.ts";

const serverLabel = (server: DiscoveredLocalServer) => `${server.host}:${server.port}`;

const sectionHeading = <Msg>(h: Html.H<Msg>, icon: LucideIconNode, title: string) =>
  h.div
    .class("flex items-center gap-2 text-sm text-muted-foreground")
    .children(
      LucideIcon(h, icon, { size: 16 }).attr("class", "pointer-events-none size-4 shrink-0"),
      h.h2.class("font-medium").children(title),
    );

// apps/web's DiscoveryList.
const discoveryList = <Msg>(h: Html.H<Msg>) =>
  h.div
    .attr("role", "list")
    .class(
      "flex flex-col divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-background",
    );

/** apps/web's PreviewRecentUrlCard. */
const recentRow = <Msg>(
  h: Html.H<Msg>,
  entry: BrowserHistoryEntry,
  options: {
    readonly onOpen: (url: string) => Msg;
    readonly onRemove: (url: string) => Msg;
    readonly disabled: boolean;
    readonly now: number;
    readonly m: M;
    readonly faviconFor: (url: string) => string | null;
  },
) => {
  const parsed = new URL(entry.url);
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  const label = `${parsed.host}${path}${parsed.search}${parsed.hash}`;
  const visitedAt = Number.isFinite(entry.lastVisitedAt)
    ? formatRelativeElapsed(Math.max(0, options.now - entry.lastVisitedAt), options.m).label
    : "";
  return h.div
    .key(entry.url)
    .attr("role", "listitem")
    .class("group relative flex w-full items-center")
    .children(
      PlainButton(h, { onPress: options.onOpen(entry.url), props: { disabled: options.disabled } })
        .class(
          "flex w-full cursor-pointer items-center gap-3 px-3 py-3 pr-10 text-left hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64",
        )
        .children(
          pageIcon(h, options.faviconFor(entry.url)),
          h.div.class("flex min-w-0 flex-1 flex-col").children(
            h.span
              .class("truncate text-sm font-medium text-foreground")
              .attr("dir", entry.title ? textDirection(entry.title) : undefined)
              .children(entry.title ?? label),
            h.span
              .attr("dir", "auto")
              .class("truncate text-xs text-muted-foreground")
              .children(entry.title === undefined ? visitedAt : `${label} · ${visitedAt}`),
          ),
        ),
      PlainButton(h, { onPress: options.onRemove(entry.url) })
        .attr("aria-label", options.m(msg`Remove ${{ url: label }} from history`))
        .class(
          "absolute right-3 cursor-pointer rounded p-1 text-muted-foreground opacity-0 pointer-coarse:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover:opacity-100",
        )
        .children(LucideIcon(h, X, { size: 14 }).attr("class", "pointer-events-none size-3.5")),
    );
};

/** apps/web's PreviewLocalServerCard. */
const serverRow = <Msg>(
  h: Html.H<Msg>,
  server: DiscoveredLocalServer,
  options: {
    readonly onOpen: (url: string) => Msg;
    readonly disabled: boolean;
    readonly m: M;
    readonly faviconFor: (url: string) => string | null;
  },
) =>
  PlainButton(h, { onPress: options.onOpen(server.url), props: { disabled: options.disabled } })
    .key(serverLabel(server))
    .attr("role", "listitem")
    .attr("aria-label", serverLabel(server))
    .class(
      "group flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64",
    )
    .children(
      pageIcon(h, options.faviconFor(server.url)),
      h.div.class("flex min-w-0 flex-1 flex-col").children(
        h.span
          .attr("dir", "auto")
          .class("truncate text-sm font-medium text-foreground")
          .children(
            server.processName ||
              options.m(msg({ context: "a local server is listening on a port" })`Listening`),
          ),
        h.span
          .attr("dir", "auto")
          .class("truncate text-xs text-muted-foreground")
          .children(serverLabel(server)),
      ),
    );

/**
 * apps/web's PreviewEmptyState: what a blank tab offers, the recently used pages and the live
 * local servers, or "No preview yet" when there are neither.
 */
export const PreviewEmptyState = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly servers: ReadonlyArray<DiscoveredLocalServer>;
    readonly recents: ReadonlyArray<BrowserHistoryEntry>;
    readonly onOpen: (url: string) => Msg;
    readonly onRemoveRecent: (url: string) => Msg;
    /** apps/web's openDisabled: a server tab's page takes no URL until this viewer has control. */
    readonly openDisabled?: boolean | undefined;
    readonly now: number;
    readonly m: M;
    /** apps/web's PreviewFaviconIcon: the favicon a desktop preview captured for the page. */
    readonly faviconFor?: ((url: string) => string | null) | undefined;
  },
) => {
  const faviconFor = options.faviconFor ?? (() => null);
  const { m, servers, recents } = options;
  const disabled = options.openDisabled === true;
  if (servers.length === 0 && recents.length === 0) {
    return Empty(h, {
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
    });
  }
  return h.div
    .class("scrollbar-gutter-both flex h-full min-h-0 overflow-y-auto px-5 py-8")
    .children(
      h.div.class("mx-auto flex w-full max-w-xl flex-col gap-6").children(
        recents.length > 0
          ? h.div.class("flex flex-col gap-3").children(
              sectionHeading(h, History, m(msg("Recently used"))),
              discoveryList(h).children(
                recents.map((entry) =>
                  recentRow(h, entry, {
                    onOpen: options.onOpen,
                    onRemove: options.onRemoveRecent,
                    disabled,
                    now: options.now,
                    m,
                    faviconFor,
                  }),
                ),
              ),
            )
          : null,
        servers.length > 0
          ? h.div
              .class("flex flex-col gap-3")
              .children(
                sectionHeading(h, RadioTower, m(msg("Local servers"))),
                discoveryList(h).children(
                  servers.map((server) =>
                    serverRow(h, server, { onOpen: options.onOpen, disabled, m, faviconFor }),
                  ),
                ),
                h.p
                  .class("px-1 text-xs text-muted-foreground")
                  .children(m(msg("Select a live local server to open it in this browser tab."))),
              )
          : null,
      ),
    );
};

/** apps/web's PreviewFaviconIcon: the captured favicon, else the BrowserMockup stand-in. */
const pageIcon = <Msg>(h: Html.H<Msg>, source: string | null) =>
  source === null
    ? browserMockup(h)
    : h.img
        .attr("src", source)
        .attr("alt", "")
        .attr("aria-hidden", "true")
        .attr("draggable", "false")
        .class("size-7 shrink-0 rounded object-contain");

/** apps/web's BrowserMockup, the favicon stand-in for a page that has none yet. */
const browserMockup = <Msg>(h: Html.H<Msg>) =>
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
