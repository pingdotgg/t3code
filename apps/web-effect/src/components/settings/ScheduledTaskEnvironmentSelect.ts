import { textDirection } from "@t3tools/shared/textDirection";
import * as UiSchema from "effect/ui/UiSchema";
import { HIGHLIGHTED_FORCED_COLORS } from "../../ui/internal.ts";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";

import { Select } from "../../ui/index.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";

// apps/web's scheduled task "Runs on" select: each environment led by its machine's icon
// (EnvironmentMachineIcon), in the trigger and in the list.

const Choice = Schema.Struct({
  value: EnvironmentId,
  label: Schema.String,
  machine: EnvironmentMachineKind,
});

const Message = UiSchema.TaggedEnum({
  RequestedOpenSelect: {},
  RequestedCloseSelect: {},
  PickedEnvironment: { value: Schema.String },
});

export const ScheduledTaskEnvironmentSelectEvents = UiSchema.TaggedEnum({
  Picked: { environmentId: EnvironmentId },
});

export const ScheduledTaskEnvironmentSelect = Html.component({
  name: "ScheduledTaskEnvironmentSelect",
  props: Schema.Struct({
    label: Schema.String,
    value: Schema.NullOr(EnvironmentId),
    choices: Schema.Array(Choice),
    disabled: Schema.Boolean,
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: Message,
  events: ScheduledTaskEnvironmentSelectEvents,
  restore: (model) => ({ ...model, open: false }),
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenSelect: ($) => $.evolve({ open: true }),
    RequestedCloseSelect: ($) => $.evolve({ open: false }),
    PickedEnvironment: ($, { value }) => {
      const picked = $.props.choices.find((choice) => choice.value === value);
      const closed = $.evolve({ open: false });
      return picked === undefined
        ? closed
        : closed.emit(ScheduledTaskEnvironmentSelectEvents.Picked({ environmentId: picked.value }));
    },
  },
  view: (h, model) => {
    const current = h.props.choices.find((choice) => choice.value === h.props.value);
    return Select.Root(h, {
      props: {
        open: model.open,
        items: h.props.choices.map((choice) => ({ value: choice.value, label: choice.label })),
        value: h.props.value,
        disabled: h.props.disabled,
        align: "end",
        alignItemWithTrigger: false,
      },
      onEmit: Select.events(h, {
        onOpen: () => Message.RequestedOpenSelect(),
        onClose: () => Message.RequestedCloseSelect(),
        onPick: (value) => Message.PickedEnvironment({ value }),
      }),
      view: (select) =>
        h.div.class("contents").children(
          Select.Trigger(h, select, {
            size: "sm",
            width: "w-full",
            icon:
              current === undefined
                ? null
                : MachineIcon(h, current.machine, 14).attr(
                    "class",
                    "pointer-events-none size-3.5 shrink-0 text-muted-foreground",
                  ),
          }).attr("aria-label", h.props.label),
          Select.Content(h, select, {
            children: h.props.choices.map((choice) =>
              select
                .item({
                  element: h.div.class(
                    "flex min-h-8 cursor-pointer select-none items-center gap-2 rounded-sm py-1 ps-2 pe-4 text-base text-foreground outline-none data-disabled:pointer-events-none data-disabled:opacity-64 data-highlighted:bg-accent data-highlighted:text-accent-foreground data-selected:bg-foreground/[0.08] sm:min-h-7 sm:text-sm",
                    HIGHLIGHTED_FORCED_COLORS,
                  ),
                  value: choice.value,
                })
                .key(choice.value)
                .children(
                  MachineIcon(h, choice.machine, 14).attr(
                    "class",
                    "pointer-events-none size-3.5 shrink-0 text-muted-foreground",
                  ),
                  select
                    .itemText(h.div.class("min-w-0 truncate"))
                    .attr("dir", textDirection(choice.label))
                    .children(choice.label),
                ),
            ),
          }),
        ),
    });
  },
});
