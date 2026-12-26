import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";
import { Check } from "lucide";

import { LucideIcon } from "./Lucide.ts";

/** apps/web's WizardSteps (ui/wizard.tsx): the numbered step strip under a wizard's title. */
export const WizardSteps = <M>(
  h: Html.H<M>,
  options: {
    readonly steps: ReadonlyArray<string>;
    readonly currentStep: number;
    readonly resolve: Messages;
    readonly isStepDisabled: (step: number) => boolean;
    readonly onStepChange: (step: number) => M;
  },
) => {
  const m = options.resolve;
  return h.ol
    .attr("role", "list")
    .attr("aria-label", m(msg("Setup progress")))
    .class(
      "grid auto-cols-fr grid-flow-col gap-1 rounded-xl bg-background p-1 ring-1 ring-black/5 dark:bg-white/4 dark:ring-white/5",
    )
    .children(
      options.steps.map((step, index) => {
        const current = index === options.currentStep;
        return h.li
          .key(step)
          .class("min-w-0")
          .children(
            h.button
              .attr("type", "button")
              .attr("aria-current", current ? "step" : undefined)
              .attr("aria-label", m(msg`${{ step }}, step ${{ number: index + 1 }}`))
              .disabled(options.isStepDisabled(index))
              .class(
                "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent max-sm:justify-center max-sm:px-2",
                current
                  ? "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5 forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]! forced-colors:[&_*]:bg-transparent!"
                  : "",
              )
              .on("click", () => options.onStepChange(index))
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .class(
                    "grid size-5 shrink-0 place-items-center rounded-full text-sm font-medium ring-1",
                    index < options.currentStep
                      ? "bg-primary text-primary-foreground ring-primary"
                      : current
                        ? "bg-primary/10 text-primary ring-primary/30"
                        : "bg-card text-muted-foreground ring-black/10 dark:bg-white/5 dark:ring-white/10",
                  )
                  .children(
                    index < options.currentStep
                      ? LucideIcon(h, Check, { size: 16 })
                      : String(index + 1),
                  ),
                h.span
                  .class(
                    "min-w-0 truncate text-sm font-medium max-sm:hidden",
                    current ? "text-foreground" : "text-muted-foreground",
                  )
                  .children(step),
              ),
          );
      }),
    );
};
