import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { Info } from "lucide";

import { Alert, Button, LucideIcon, Tooltip } from "../../ui/index.ts";

/** A dismissable error or notice line under a page's sections. */
export const AgentsBanner = <M>(
  h: Html.H<M>,
  options: { readonly tone: "error" | "info"; readonly text: string; readonly onDismiss: M },
  resolve: Messages = mSource,
) =>
  Alert(h, { variant: options.tone === "error" ? "error" : "default", size: "sm" })
    .class("flex items-start justify-between gap-3")
    .children(
      h.span.class("min-w-0 [overflow-wrap:anywhere]").children(options.text),
      Button(h, { variant: "ghost-muted", size: "micro", onPress: options.onDismiss })
        .attr("aria-label", resolve(msg("Dismiss")))
        .children(resolve(msg("Dismiss"))),
    );

/** apps/web's ConnectionStatusDot, without the live ping: it would repaint forever. */
export const StatusDot = <M>(h: Html.H<M>, key: string, dotClass: string, label: string) =>
  Tooltip.Trigger(h, {
    key,
    label,
    popupClass: "whitespace-pre-wrap",
    render: (trigger) =>
      trigger(h.button)
        .attr("type", "button")
        .attr("aria-label", label)
        .class(
          "relative flex size-3 shrink-0 cursor-help items-center justify-center rounded-full outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        )
        .children(h.span.class("relative inline-flex size-2 rounded-full", dotClass)),
  });

/** Stands in for a value a translated sentence sets apart, so `MonoText` can find it. */
export const MONO_SLOT = "\uE000";

/**
 * A translated sentence with `MONO_SLOT` passed for one placeholder, drawn with `value` set in
 * mono there, as apps/web's `<T>` messages wrap a `<Var>` in a mono span.
 */
export const MonoText = <M>(h: Html.H<M>, sentence: string, value: string) => {
  const at = sentence.indexOf(MONO_SLOT);
  return at === -1
    ? sentence
    : [
        sentence.slice(0, at),
        h.span.class("font-mono tabular-nums").children(value),
        sentence.slice(at + MONO_SLOT.length),
      ];
};

const accessTimestampFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

/** apps/web's formatAccessTimestamp, for pairing links, clients and approvals. */
export function formatAccessTimestamp(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : accessTimestampFormatter.format(parsed);
}

/** apps/web's SettingsUnavailableGroup: a warning line, then its rows dimmed. */
export const UnavailableGroup = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  message: string,
  children: C,
) =>
  h.div
    .class("border-border/60 bg-muted/20 py-1.5")
    .children(
      h.div
        .class(
          "flex items-start gap-2 px-3 py-2 text-xs leading-relaxed text-muted-foreground sm:px-4",
        )
        .children(
          h.span
            .class("mt-0.5 flex shrink-0 text-warning")
            .children(LucideIcon(h, Info, { size: 14 })),
          h.p.children(message),
        ),
      h.div
        .class(
          "*:not-first:border-t *:not-first:border-border/50 [&>[data-slot=settings-row]]:rounded-none [&_h3]:opacity-64 [&_p]:opacity-64",
        )
        .children(children),
    );
