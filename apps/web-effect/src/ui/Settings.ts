import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { Collapsible as KitCollapsible } from "effect/ui/kit";

import { Icons } from "../components/Icons.ts";
import { Button } from "./Button.ts";
import { Skeleton } from "./Skeleton.ts";

// The settings layout from apps/web/src/components/settings/settingsLayout.tsx: a page column of
// titled sections, each a card of rows with the title and description on the left and the control
// on the right.

export type SettingsPageWidth = "readable" | "wide" | "expanded";

const PAGE_WIDTHS: Record<SettingsPageWidth, string> = {
  readable: "max-w-4xl",
  wide: "max-w-5xl",
  expanded: "max-w-6xl",
};

/** The space between a page's sections. */
export type SettingsPageGap = "default" | "tight" | "loose";

const PAGE_GAPS: Record<SettingsPageGap, string> = {
  default: "gap-8",
  tight: "gap-6",
  loose: "gap-10",
};

/** The space under a page's last section; `default` leaves room to scroll past it. */
export type SettingsPageEnd = "default" | "none" | "xs" | "sm";

const PAGE_ENDS: Record<SettingsPageEnd, string> = {
  default: "pb-12",
  none: "pb-0",
  xs: "pb-2",
  sm: "pb-4",
};

/** The page column every settings section renders into (apps/web's SettingsPageContainer). */
export const Page = <M>(
  h: Html.H<M>,
  options: {
    readonly width?: SettingsPageWidth | undefined;
    readonly gap?: SettingsPageGap | undefined;
    readonly end?: SettingsPageEnd | undefined;
  } = {},
) =>
  h.div
    .attr("data-slot", "settings-page")
    .class(
      "mx-auto flex w-full flex-col px-5 pt-6 sm:px-6",
      PAGE_GAPS[options.gap ?? "default"],
      PAGE_ENDS[options.end ?? "default"],
      PAGE_WIDTHS[options.width ?? "readable"],
    );

export const Section = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly id?: string | undefined;
    readonly hideTitle?: boolean | undefined;
    /** Drawn before the title, as apps/web's Archive sections show the project icon. */
    readonly icon?: View.Input<M> | undefined;
    /** Next to the title, such as a count or an info button. */
    readonly titleAction?: View.Input<M> | undefined;
    readonly headerAction?: View.Input<M> | undefined;
    /** A line under the title on what the section is for, when its rows don't say. */
    readonly description?: View.Input<M> | undefined;
    /** Rows without the card, for a section of free-form content. */
    readonly plain?: boolean | undefined;
    readonly children: C;
  },
) =>
  h.section
    .attr("id", options.id)
    .attr("aria-label", options.title)
    .attr("data-slot", "settings-section")
    .class(options.hideTitle ? "" : "space-y-2.5")
    .children(
      options.hideTitle
        ? h.h2.class("sr-only").children(options.title)
        : h.div
            .class(
              "flex min-h-7 flex-wrap items-start justify-between gap-x-4 gap-y-1 px-3 sm:px-4",
            )
            .children(
              h.div
                .class("flex min-w-0 items-center gap-1")
                .children(
                  h.h2
                    .class(
                      "flex min-h-7 items-center gap-2 text-base font-semibold text-foreground",
                    )
                    .children(options.icon ?? null, options.title),
                  options.titleAction ?? null,
                ),
              options.headerAction === undefined || options.headerAction === null
                ? null
                : h.div
                    .class("flex min-h-7 min-w-7 items-center justify-end gap-2")
                    .children(options.headerAction),
              options.description === undefined || options.description === null
                ? null
                : h.p.class("w-full text-xs text-muted-foreground").children(options.description),
            ),
      h.div
        .attr("data-slot", "settings-group")
        .class(
          options.plain
            ? "space-y-1"
            : "relative overflow-visible rounded-xl border border-border/60 bg-card/40 text-foreground shadow-xs/5 *:not-first:border-t *:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none",
        )
        .children(options.children),
    );

/** The small undo button shown next to a setting that differs from its default. */
export const ResetButton = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly onPress: M;
    /** Resolves this primitive's own copy; pass `messagesFor(h.reads.i18n.locale)`. */
    readonly resolve?: Messages | undefined;
    /** What the reset goes back to, such as "Reset to inherited value"; "Reset to default" if absent. */
    readonly tooltip?: string | undefined;
  },
) =>
  Button(h, { variant: "ghost-muted", size: "icon-micro", onPress: options.onPress })
    .attr("aria-label", options.label)
    .attr("title", options.tooltip ?? (options.resolve ?? mSource)(msg("Reset to default")))
    .children(Icons.rotateCcw(h, 11));

/** One setting: title, description and status on the left, the control on the right. */
export const Row = <M, C extends View.Children<M> = [], K extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly id?: string | undefined;
    readonly title: View.Input<M>;
    readonly description?: View.Input<M> | undefined;
    readonly status?: View.Input<M> | undefined;
    readonly badge?: View.Input<M> | undefined;
    /** Usually a `ResetButton`; its slot is reserved so titles don't shift when it appears. */
    readonly reset?: View.Input<M> | undefined;
    /** Pass an array (`[child]`) to keep a component child's requirements, as `children` does. */
    readonly control?: View.Input<M> | undefined;
    /** Instead of `control`: keeps a component child's requirements, as `children` does. */
    readonly controls?: K | undefined;
    /** Content under the row, such as an expanded editor. */
    readonly children?: C;
    readonly disabled?: boolean | undefined;
    /** `compact` is the tighter row of a list inside a section, such as a project's folders. */
    readonly density?: "default" | "compact" | undefined;
    readonly tone?: "default" | "warning" | undefined;
  },
) => {
  const present = (input: View.Input<M> | undefined) => input !== undefined && input !== null;
  // `[]` or only `null`/`false` entries is no content, so a conditional editor keeps `py-3`.
  const hasChildren =
    options.children?.some((child) => child !== null && child !== undefined && child !== false) ??
    false;
  return h.div
    .attr("id", options.id)
    .attr("data-slot", "settings-row")
    .attr("aria-disabled", options.disabled ? "true" : undefined)
    .class(
      "group/settings-row @container/settings-row rounded-xl px-3 sm:px-4 aria-disabled:opacity-64 aria-disabled:[&_*]:text-muted-foreground",
      options.density === "compact" ? "py-2" : hasChildren ? "pt-3 pb-1" : "py-3",
      options.tone === "warning" ? "text-warning" : "",
    )
    .children(
      h.div
        .class(
          "flex flex-col gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-8",
        )
        .children(
          h.div
            .class("min-w-0 flex-1 space-y-1")
            .children(
              h.div
                .class("flex min-h-5 items-center gap-1.5")
                .children(
                  h.h3.class("min-w-0 text-sm font-medium text-foreground").children(options.title),
                  present(options.badge) ? options.badge : null,
                  h.span
                    .class("inline-flex size-5 shrink-0 items-center justify-center")
                    .children(present(options.reset) ? options.reset : null),
                ),
              present(options.description)
                ? h.p
                    .class("max-w-2xl text-pretty text-xs leading-normal text-muted-foreground")
                    .children(options.description)
                : null,
              present(options.status)
                ? h.div.class("pt-0.5 text-xs text-muted-foreground").children(options.status)
                : null,
            ),
          options.controls !== undefined
            ? controlSlot(h).children(options.controls)
            : present(options.control)
              ? controlSlot(h).children(options.control)
              : null,
        ),
      hasChildren ? options.children : null,
    );
};

/**
 * apps/web's SettingsInertControl: a locked control stays visible but unusable. Its focusable
 * wrapper is named by the setting (`label`, else the reason) and describes why it is locked.
 */
export const InertControl = <M>(
  h: Html.H<M>,
  options: {
    readonly control: View.Input<M>;
    readonly reason: string;
    readonly label?: View.Input<M> | undefined;
  },
) =>
  h.span
    .attr("tabindex", "0")
    .attr("role", "group")
    .attr("aria-disabled", "true")
    .attr("aria-label", typeof options.label === "string" ? options.label : options.reason)
    .attr("aria-description", options.reason)
    .attr("title", options.reason)
    .class(
      "flex w-full cursor-not-allowed items-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @min-[32rem]/settings-row:w-auto",
    )
    .children(
      h.div
        .attr("inert", "")
        .class("flex w-full items-center gap-2 opacity-50 @min-[32rem]/settings-row:w-auto")
        .children(options.control),
    );

const controlSlot = <M>(h: Html.H<M>) =>
  h.div.class(
    "flex w-full min-w-0 shrink-0 items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end @min-[32rem]/settings-row:[&_[data-slot=select-trigger]]:min-w-40",
  );

const SKELETON_CONTROLS = {
  switch: { shape: "pill", class: "h-5 w-9" },
  select: { shape: "card", class: "h-8 w-40 sm:h-7" },
  button: { shape: "block", class: "h-7 w-16 sm:h-6" },
} as const;

/**
 * Stand-ins for `Row`s that are still loading, one per entry in `controls`, laid out at a row's
 * height so nothing moves when the real rows arrive. `label` is the loading copy screen readers get.
 */
export const SkeletonRows = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly controls: ReadonlyArray<keyof typeof SKELETON_CONTROLS | null>;
  },
) =>
  h.div
    .attr("role", "status")
    .attr("aria-label", options.label)
    .attr("data-slot", "settings-skeleton")
    .class("divide-y divide-border/50")
    .children(
      options.controls.map((control, index) =>
        h.div
          .key(String(index))
          .attr("aria-hidden", "true")
          .class("@container/settings-row px-3 py-3 sm:px-4")
          .children(
            h.div
              .class(
                "flex flex-col gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-8",
              )
              .children(
                h.div
                  .class("min-w-0 flex-1 space-y-1")
                  .children(
                    h.div
                      .class("flex h-5 items-center")
                      .children(Skeleton(h, { shape: "pill" }).class("h-4 w-40")),
                    h.div
                      .class("flex h-[18px] items-center")
                      .children(Skeleton(h, { shape: "pill" }).class("h-3 w-full max-w-xs")),
                  ),
                control === null
                  ? null
                  : Skeleton(h, { shape: SKELETON_CONTROLS[control].shape }).class(
                      SKELETON_CONTROLS[control].class,
                    ),
              ),
          ),
      ),
    );

/** A muted line inside a section card, such as "No projects yet". */
export const Note = <M>(
  h: Html.H<M>,
  options: {
    readonly size?: "sm" | "xs" | undefined;
    readonly tone?: "muted" | "warning" | undefined;
  } = {},
) =>
  h.p
    .attr("data-slot", "settings-note")
    .class(
      "px-3 py-3 sm:px-4",
      options.size === "xs" ? "text-xs" : "text-sm",
      options.tone === "warning" ? "text-warning" : "text-muted-foreground",
    );

/**
 * The "Advanced" fold at the bottom of a section, on ui-kit's `Collapsible`. Two folds under one
 * component need distinct keys; without `key`, the fold is keyed by its `onToggle` message.
 */
export const AdvancedFold = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined;
    readonly open: boolean;
    readonly onToggle: M;
    /** Keeps the closed panel's rows mounted, for a fold holding work in progress. */
    readonly keepMounted?: boolean | undefined;
    readonly label?: string | undefined;
    /** Resolves this primitive's own copy; pass `messagesFor(h.reads.i18n.locale)`. */
    readonly resolve?: Messages | undefined;
    readonly children: C;
  },
) =>
  KitCollapsible(h, {
    key: options.key ?? JSON.stringify(options.onToggle),
    props: { open: options.open, keepMounted: options.keepMounted === true },
    onEmit: (event) => (event._tag === "Toggled" ? options.onToggle : undefined),
    view: (fold) =>
      fold
        .root(h.div.attr("data-slot", "settings-advanced-fold"))
        .children(
          fold
            .trigger(
              h.button.class(
                "group flex min-h-10 w-full cursor-pointer items-center gap-1.5 px-3 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4",
              ),
            )
            .children(
              h.span
                .class("inline-flex transition-transform group-data-panel-open:rotate-90")
                .children(Icons.chevronRight(h, 14)),
              options.label ?? (options.resolve ?? mSource)(msg("Advanced")),
            ),
          fold
            .panel(
              h.div.class(
                "border-t border-border [&>*:not(:first-child)]:border-t [&>*:not(:first-child)]:border-border [&_[data-slot=settings-row]]:rounded-none",
              ),
            )
            ?.children(options.children) ?? null,
        ),
  });
