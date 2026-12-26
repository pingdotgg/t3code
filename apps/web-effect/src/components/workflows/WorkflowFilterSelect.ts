import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";

import { Select } from "../../ui/index.ts";
import { WorkflowChip } from "./workflowUi.ts";

// apps/web's filter pickers over the Workflows list: a Base UI Select whose items can lead with
// the workflow's colour chip or end with a count. The open state lives here; the page hears picks.

const Choice = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  /** The workflow whose chip leads the item. */
  chip: Schema.optional(Schema.String),
  /** How many the choice holds, at the item's end. */
  count: Schema.optional(Schema.Number),
});

const Message = UiSchema.TaggedEnum({
  RequestedOpenSelect: {},
  RequestedCloseSelect: {},
  PickedChoice: { value: Schema.String },
});

export const WorkflowFilterSelectEvents = UiSchema.TaggedEnum({
  Picked: { value: Schema.String },
});

export const WorkflowFilterSelect = Html.component({
  name: "WorkflowFilterSelect",
  props: Schema.Struct({
    label: Schema.String,
    value: Schema.String,
    choices: Schema.Array(Choice),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: Message,
  events: WorkflowFilterSelectEvents,
  restore: (model) => ({ ...model, open: false }),
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenSelect: ($) => $.evolve({ open: true }),
    RequestedCloseSelect: ($) => $.evolve({ open: false }),
    PickedChoice: ($, { value }) =>
      $.evolve({ open: false }).emit(WorkflowFilterSelectEvents.Picked({ value })),
  },
  view: (h, model) =>
    Select.Root(h, {
      props: {
        open: model.open,
        items: h.props.choices.map((choice) => ({ value: choice.value, label: choice.label })),
        value: h.props.value,
      },
      onEmit: Select.events(h, {
        onOpen: () => Message.RequestedOpenSelect(),
        onClose: () => Message.RequestedCloseSelect(),
        onPick: (value) => Message.PickedChoice({ value }),
      }),
      view: (select) =>
        h.div.class("contents").children(
          Select.Trigger(h, select, { size: "sm", width: "w-auto" }).attr(
            "aria-label",
            h.props.label,
          ),
          Select.Content(h, select, {
            children: h.props.choices.map((choice) =>
              Select.Item(h, select, {
                value: choice.value,
                label: choice.label,
                icon: choice.chip === undefined ? null : WorkflowChip(h, choice.chip),
                trailing:
                  choice.count === undefined
                    ? null
                    : h.span
                        .class("ms-3 text-muted-foreground tabular-nums")
                        .children(String(choice.count)),
              }).key(choice.value),
            ),
          }),
        ),
    }),
});
