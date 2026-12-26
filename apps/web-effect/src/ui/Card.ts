import type * as Html from "effect/ui/html/Html";

// A bordered surface, with optional header / content / footer slots. Each returns its builder.

/** `muted` is a card that only says why something isn't here, in secondary text. */
export const Root = <M>(
  h: Html.H<M>,
  options: {
    readonly radius?: "default" | "large" | undefined;
    readonly tone?: "default" | "muted" | undefined;
  } = {},
) =>
  h.div
    .attr("data-slot", "card")
    .class(
      "relative flex flex-col border border-border bg-card",
      options.radius === "large" ? "rounded-2xl" : "rounded-xl",
      options.tone === "muted" ? "text-muted-foreground" : "text-card-foreground",
    );

export const Header = <M>(h: Html.H<M>) =>
  h.div.attr("data-slot", "card-header").class("flex flex-col gap-1 px-4 pt-4");

export const Title = <M>(
  h: Html.H<M>,
  options: { readonly weight?: "semibold" | "medium" | undefined } = {},
) =>
  h.h3
    .attr("data-slot", "card-title")
    .class(
      "text-sm text-foreground",
      options.weight === "medium" ? "font-medium" : "font-semibold",
    );

export const Description = <M>(h: Html.H<M>) =>
  h.p.attr("data-slot", "card-description").class("text-xs text-muted-foreground");

export const Content = <M>(h: Html.H<M>) => h.div.attr("data-slot", "card-content").class("p-4");

export const Footer = <M>(h: Html.H<M>) =>
  h.div
    .attr("data-slot", "card-footer")
    .class("flex items-center justify-end gap-2 border-t border-border px-4 py-3");
