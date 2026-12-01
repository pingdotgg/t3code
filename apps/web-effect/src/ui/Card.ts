import type { Html } from "@effect/ui/html";

import { withBaseClass } from "./internal.ts";

// A bordered surface, with optional header / content / footer slots. Each returns its builder.

export const Root = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.div.attr("data-slot", "card"),
    "relative flex flex-col rounded-xl border border-border bg-card text-card-foreground",
  );

export const Header = <M>(h: Html.H<M>) =>
  withBaseClass(h.div.attr("data-slot", "card-header"), "flex flex-col gap-1 px-4 pt-4");

export const Title = <M>(h: Html.H<M>) =>
  withBaseClass(h.h3.attr("data-slot", "card-title"), "text-sm font-semibold text-foreground");

export const Description = <M>(h: Html.H<M>) =>
  withBaseClass(h.p.attr("data-slot", "card-description"), "text-xs text-muted-foreground");

export const Content = <M>(h: Html.H<M>) =>
  withBaseClass(h.div.attr("data-slot", "card-content"), "p-4");

export const Footer = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.div.attr("data-slot", "card-footer"),
    "flex items-center justify-end gap-2 border-t border-border px-4 py-3",
  );
