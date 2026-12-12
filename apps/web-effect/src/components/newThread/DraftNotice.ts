import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { X } from "lucide";

import { Button, LucideIcon } from "../../ui/index.ts";

/**
 * apps/web's ComposerBannerStack `detached` card, as the draft hero shows its composer notices:
 * a whole card of its own below the composer, so a notice never moves the centered composer.
 * The attached stack and its colors live in `composer/ComposerBanner.ts`.
 */
export interface DraftNoticeItem<M> {
  readonly id: string;
  readonly variant: "default" | "error" | "warning";
  readonly icon: View.Content<M>;
  readonly title: string;
  readonly description?: string | undefined;
  readonly dismiss?: { readonly label: string; readonly message: M } | undefined;
}

const SURFACE =
  "[--chat-composer-attached-surface:var(--chat-composer-glass-surface,var(--card))] dark:[--chat-composer-attached-surface:var(--chat-composer-glass-surface,var(--surface-raised))] [html[data-theme-id]_&]:[--chat-composer-attached-surface:var(--app-theme-surface-raised)]";

const VARIANT_COLORS = {
  default:
    "[--chat-composer-attached-outline:var(--chat-composer-outline,color-mix(in_srgb,var(--contrast-foreground)_8%,transparent))] dark:[--chat-composer-attached-outline:var(--chat-composer-outline,color-mix(in_srgb,var(--color-white)_5%,transparent))]",
  error:
    "[--chat-composer-attached-outline:color-mix(in_srgb,var(--error)_32%,transparent)] [--chat-composer-attached-tint:color-mix(in_srgb,var(--error)_8%,transparent)]",
  warning:
    "[--chat-composer-attached-outline:color-mix(in_srgb,var(--warning)_28%,transparent)] [--chat-composer-attached-tint:color-mix(in_srgb,var(--warning)_8%,transparent)]",
} as const;

const ROOT = [
  SURFACE,
  "relative isolate border-0 bg-transparent shadow-none [--chat-composer-attached-tint:transparent]",
  "[--chat-composer-attachment-overlap:0px] before:rounded-2xl",
  "before:pointer-events-none before:absolute before:inset-0 before:-z-1 before:border before:border-(--chat-composer-attached-outline)",
  "before:bg-(--chat-composer-attached-surface)/(--glass-opacity) before:bg-linear-to-b before:from-(--chat-composer-attached-tint) before:to-(--chat-composer-attached-tint) before:backdrop-blur-(--glass-blur) before:backdrop-saturate-(--glass-saturation)",
  "before:shadow-composer dark:before:shadow-composer-dark",
  "not-supports-[((backdrop-filter:blur(1px))_or_(-webkit-backdrop-filter:blur(1px)))]:before:bg-(--chat-composer-attached-surface)",
  "@container min-w-0 px-1 py-1.25 text-xs/4 [--composer-banner-icon-column:--spacing(7)] sm:[--composer-banner-icon-column:--spacing(6)]",
  "[&>[data-composer-banner-row]>[data-slot=composer-banner-actions]>[data-slot=button]:last-child]:rounded-e-xl",
].join(" ");

const ROW =
  "group/banner-row flex min-h-(--composer-banner-icon-column) w-full min-w-0 flex-wrap items-center gap-x-1 text-start";

export const DraftNotice = <M>(h: Html.H<M>, item: DraftNoticeItem<M>) =>
  h.div
    .key(item.id)
    .attr("data-composer-banner-stack", "true")
    .class(
      "transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none",
    )
    .children(
      h.div
        .attr("data-slot", "composer-banner")
        .attr("data-composer-banner-surface", "detached")
        .attr("data-variant", item.variant)
        .attr("role", item.variant === "default" ? undefined : "alert")
        .class(ROOT, VARIANT_COLORS[item.variant])
        .children(
          h.div
            .attr("data-composer-banner-row", "true")
            .class(ROW)
            .children(
              h.span
                .attr("aria-hidden", "true")
                .attr("data-slot", "composer-banner-icon")
                .class(
                  "flex h-(--composer-banner-icon-column) w-(--composer-banner-icon-column) flex-none items-center justify-center self-start text-muted-foreground [&>svg]:size-3",
                )
                .children(item.icon),
              h.span
                .attr("data-slot", "composer-banner-content")
                .class(
                  "flex min-w-0 max-w-[calc(100%-var(--composer-banner-icon-column)-var(--spacing))] grow items-baseline gap-1 whitespace-nowrap",
                )
                .children(
                  h.span
                    .class("min-w-0 truncate font-medium leading-7 sm:leading-6")
                    .attr("title", item.title)
                    .children(item.title),
                  item.description &&
                    h.span
                      .class("w-0 min-w-0 grow truncate text-muted-foreground @max-[400px]:sr-only")
                      .attr("title", item.description)
                      .children(item.description),
                ),
              item.dismiss &&
                h.span
                  .attr("data-slot", "composer-banner-actions")
                  .class("ms-auto flex items-center justify-end gap-1")
                  .children(
                    Button(h, { size: "icon-xs", variant: "ghost", onPress: item.dismiss.message })
                      .attr("aria-label", item.dismiss.label)
                      .children(LucideIcon(h, X, { size: 14 }).attr("class", "size-3.5")),
                  ),
            ),
        ),
    );
