import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronDown, ChevronUp, X } from "lucide";

import { findBarStep, findStepFromShortcut } from "../lib/keybindings.ts";
import { Button, LucideIcon, type LucideIconNode } from "../ui/index.ts";

/** Focuses and selects the query when the bar opens, and again for each find shortcut. */
const FocusFindField = Mount.make(
  "t3/FocusFindField",
  { args: { request: Schema.Number } },
  (input: HTMLInputElement, args, changes) =>
    Stream.runForEach(Stream.concat(Stream.make(args), changes), () =>
      Effect.sync(() => {
        // TestHost nodes are not DOM elements.
        if (typeof input.select !== "function") return;
        input.focus();
        input.select();
      }),
    ).pipe(Effect.as(Component.noop)),
);

/** apps/web's FindBar: the query, its match count and its steps, over the surface it searches. */
export const FindBar = <Msg>(
  h: Html.H<Msg>,
  input: {
    readonly label: string;
    readonly query: string;
    /** The `active/total` count; empty while nothing has been searched. */
    readonly countLabel: string;
    readonly noResults: boolean;
    readonly navigationDisabled: boolean;
    /** Bumped by each find shortcut, so an open bar takes focus and selects its query again. */
    readonly request: number;
    readonly onQuery: (query: string) => Msg;
    readonly onStep: (forward: boolean) => Msg;
    readonly onClose: Msg;
    readonly className?: string | undefined;
    readonly m: M;
  },
) => {
  const m = input.m;
  // Escape closes from the input or from a button the bar's last click left focused. Mod+(Shift+)G
  // steps from anywhere in the bar (apps/web's findBarStepFromKey); only the innermost handler
  // hears a key, so each one in the bar takes both.
  const barKey = (press: Html.KeyPayload) => {
    if (press.composing) return undefined;
    const step = findStepFromShortcut(press);
    if (step !== null) return input.onStep(step === 1);
    return press.key === "Escape" ? input.onClose : undefined;
  };
  const step = (label: string, icon: LucideIconNode, forward: boolean) =>
    Button(h, {
      variant: "ghost",
      size: "icon-xs",
      disabled: input.navigationDisabled,
      onPress: input.onStep(forward),
    })
      .attr("aria-label", label)
      .on("keydown", barKey, { preventDefault: true })
      .children(LucideIcon(h, icon, { size: 14 }));
  return h.div
    .key("find")
    .attr("role", "search")
    .attr("aria-label", input.label)
    .on("keydown", (press) => (press.key === "Escape" ? undefined : barKey(press)), {
      preventDefault: true,
    })
    .class(
      "pointer-events-auto absolute z-40 flex h-9 w-[min(22rem,calc(100%-1.5rem))] items-center gap-1 rounded-lg border border-border bg-popover ps-3 pe-1 text-popover-foreground shadow-lg",
      input.className ?? "top-3 right-3",
    )
    .children(
      h.input
        .attr("type", "search")
        .attr("aria-label", input.label)
        .attr("placeholder", input.label)
        .attr("maxlength", "200")
        .attr("spellcheck", "false")
        .attr("autocomplete", "off")
        .class("min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-placeholder")
        .onMount(FocusFindField({ request: input.request }))
        .value(input.query)
        .on("input", ({ value }) => input.onQuery(value))
        .on(
          "keydown",
          (press) => {
            if (press.composing) return undefined;
            const step = findBarStep(press);
            if (step !== null) return input.onStep(step === 1);
            return barKey(press);
          },
          { preventDefault: true },
        ),
      h.span
        .attr("aria-live", "polite")
        .class(
          `min-w-10 text-center text-xs tabular-nums ${input.noResults ? "text-destructive" : "text-muted-foreground"}`,
        )
        .children(input.countLabel),
      step(m(msg("Previous match")), ChevronUp, false),
      step(m(msg("Next match")), ChevronDown, true),
      Button(h, { variant: "ghost", size: "icon-xs", onPress: input.onClose })
        .attr("aria-label", m(msg("Close find")))
        .on("keydown", barKey, { preventDefault: true })
        .children(LucideIcon(h, X, { size: 14 })),
    );
};
