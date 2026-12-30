import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Check, ChevronDown, Circle, CircleDot } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { Button, LucideIcon } from "../../../ui/index.ts";
import { SECTION, SECTION_RULE, sectionHeading } from "../detailsStyles.ts";

// apps/web ThreadDetailsTasks: the agent's latest task list; collapsed, it keeps only the current
// step. The card here has only apps/web's full density, so the compact line is left out.

const STATUS_LABEL = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("Running"),
  completed: msg("Completed"),
};

const STATUS_ICON = { pending: Circle, running: CircleDot, completed: Check };

const STATUS_ICON_TONE = {
  pending: "text-muted-foreground/40",
  running: "text-primary",
  completed: "text-success",
};

const STATUS_TEXT_TONE = {
  pending: "text-muted-foreground",
  running: "text-foreground/90",
  completed: "text-muted-foreground/60",
};

const TasksSectionMessage = UiSchema.TaggedEnum({ ToggledExpanded: {} });

export const TasksSection = Html.component({
  name: "ThreadDetailsTasks",
  props: Schema.Struct({ steps: Schema.Array(OrchestrationV2PlanStep) }),
  model: Schema.Struct({ expanded: Schema.Boolean }),
  message: TasksSectionMessage,
  reads: { i18n: I18n },
}).make({
  init: () => ({ expanded: false }),
  update: {
    ToggledExpanded: ($) => $.evolve({ expanded: !$.model.expanded }),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const steps = h.props.steps;
    const total = steps.length;
    const done = steps.filter((step) => step.status === "completed").length;
    const current =
      steps.find((step) => step.status === "running") ??
      steps.find((step) => step.status === "pending");
    const shown = model.expanded ? steps : current === undefined ? [] : [current];
    return h.section
      .attr("aria-labelledby", "thread-details-tasks-heading")
      .class(SECTION, SECTION_RULE)
      .children(
        sectionHeading(h, "thread-details-tasks-heading", m(msg("Tasks")), [
          Button(h, {
            variant: "ghost-muted",
            size: "micro",
            onPress: TasksSectionMessage.ToggledExpanded(),
          })
            .attr("aria-expanded", model.expanded ? "true" : "false")
            .attr(
              "aria-label",
              model.expanded
                ? m(msg`Collapse tasks, ${{ done }} of ${{ total }} completed`)
                : m(msg`Expand tasks, ${{ done }} of ${{ total }} completed`),
            )
            .children(
              h.span
                .class(
                  "text-2xs font-medium tabular-nums",
                  done === total ? "text-success-foreground" : "text-muted-foreground",
                )
                .children(`${done}/${total}`),
              LucideIcon(h, ChevronDown, { size: 12 }).attr(
                "class",
                model.expanded
                  ? "size-3 shrink-0 transition-transform"
                  : "size-3 shrink-0 transition-transform -rotate-90",
              ),
            ),
        ]),
        h.ul
          .attr("data-thread-details-task-list", "")
          // Space scrolls a long list instead of typing into the draft.
          .attr("aria-keyshortcuts", "Space Shift+Space")
          .class("flex max-h-48 flex-col overflow-y-auto text-xs")
          .children(
            !model.expanded &&
              current === undefined &&
              h.li.class("px-2.5 py-1 text-muted-foreground/60").children(m(msg("All done"))),
            shown.map((step) =>
              h.li
                .key(step.id)
                .class("flex min-w-0 items-start gap-2 px-2.5 py-1")
                .children(
                  h.span
                    .attr("aria-hidden", "true")
                    .class(
                      "flex h-4 shrink-0 items-center [&>svg]:size-3.5",
                      STATUS_ICON_TONE[step.status],
                    )
                    .children(LucideIcon(h, STATUS_ICON[step.status], { size: 14 })),
                  h.span
                    .class("min-w-0 flex-1 wrap-anywhere", STATUS_TEXT_TONE[step.status])
                    .children(
                      h.span.class("sr-only").children(`${m(STATUS_LABEL[step.status])}: `),
                      step.text,
                    ),
                  step.durationMs !== undefined &&
                    h.span
                      .class("shrink-0 text-3xs/4 text-muted-foreground/50 tabular-nums")
                      .children(formatDuration(step.durationMs, m)),
                ),
            ),
          ),
      );
  },
});
