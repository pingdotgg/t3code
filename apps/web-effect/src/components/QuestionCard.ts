import { RuntimeRequestId } from "@t3tools/contracts";
import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";

import { UserInputQuestion } from "../model.ts";
import { Badge, Button, Card, Input, PlainButton } from "../ui/index.ts";

export const QuestionCardProps = Schema.Struct({
  requestId: RuntimeRequestId,
  questions: Schema.Array(UserInputQuestion),
  status: Schema.String,
});
export type QuestionCardProps = typeof QuestionCardProps.Type;

export const QuestionCardModel = Schema.Struct({
  answers: Schema.Record(Schema.String, Schema.String),
});
export type QuestionCardModel = typeof QuestionCardModel.Type;

export const QuestionCardMessage = UiSchema.TaggedEnum({
  SelectedOption: {
    questionId: Schema.String,
    value: Schema.String,
    multiSelect: Schema.Boolean,
  },
  UpdatedCustomAnswer: { questionId: Schema.String, value: Schema.String },
  PressedSubmit: {},
  PressedDismiss: {},
});
export type QuestionCardMessage = typeof QuestionCardMessage.Type;

export const QuestionCardEvents = UiSchema.TaggedEnum({
  SubmittedAnswers: {
    requestId: RuntimeRequestId,
    answers: Schema.Record(Schema.String, Schema.String),
  },
  Dismissed: {
    requestId: RuntimeRequestId,
  },
});
export type QuestionCardEvents = typeof QuestionCardEvents.Type;

export const QuestionCard = Html.component({
  name: "QuestionCard",
  props: QuestionCardProps,
  model: QuestionCardModel,
  message: QuestionCardMessage,
  events: QuestionCardEvents,
  reads: { i18n: { owner: I18n, optional: true } },
}).make({
  init: () => ({ answers: {} }),
  update: {
    SelectedOption: ($, { questionId, value, multiSelect }) =>
      $.evolve({
        answers: (prev) => {
          if (!multiSelect) {
            return { ...prev, [questionId]: value };
          }
          const current = (prev[questionId] ?? "")
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          const next = current.includes(value)
            ? current.filter((s) => s !== value)
            : [...current, value];
          return { ...prev, [questionId]: next.join(", ") };
        },
      }),
    UpdatedCustomAnswer: ($, { questionId, value }) =>
      $.evolve({
        answers: (prev) => ({ ...prev, [questionId]: value }),
      }),
    PressedSubmit: ($) =>
      $.emit(
        QuestionCardEvents.SubmittedAnswers({
          requestId: $.props.requestId,
          answers: $.model.answers,
        }),
      ),
    PressedDismiss: ($) => $.emit(QuestionCardEvents.Dismissed({ requestId: $.props.requestId })),
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n?.locale);
    const isPending = h.props.status === "pending";
    const hasAnyAnswer = h.props.questions.every(
      (q) => (model.answers[q.id]?.trim().length ?? 0) > 0,
    );

    return Card.Root(h)
      .attr("aria-label", m(msg("Agent question")))
      .class("p-4 text-xs")
      .children(
        h.div.class("mb-3 flex items-center justify-between").children(
          h.span.class("font-semibold text-foreground").children(m(msg("Agent question"))),
          Badge(h, { variant: isPending ? "info" : "secondary", size: "sm" })
            .class("uppercase")
            .children(h.props.status),
        ),

        h.div.class("flex flex-col gap-4").children(
          h.props.questions.map((question) => {
            const selected = model.answers[question.id] ?? "";
            return h.div
              .key(question.id)
              .class("flex flex-col gap-2")
              .children(
                h.div.class("text-[13px] font-medium text-foreground").children(question.question),
                question.options.length > 0 &&
                  h.div.class("flex flex-col gap-1.5").children(
                    question.options.map((opt) => {
                      const selectedValues = question.multiSelect
                        ? selected
                            .split(",")
                            .map((s) => s.trim())
                            .filter((s) => s.length > 0)
                        : [selected];
                      const isSelected = selectedValues.includes(opt.value);
                      return PlainButton(h, {
                        props: { disabled: !isPending },
                        onPress: QuestionCardMessage.SelectedOption({
                          questionId: question.id,
                          value: opt.value,
                          multiSelect: question.multiSelect,
                        }),
                      })
                        .key(opt.value)
                        .attr("aria-label", opt.label)
                        .attr("aria-pressed", isSelected ? "true" : "false")
                        .class(
                          "flex flex-col items-start rounded-lg border px-3 py-2 text-left transition disabled:opacity-60",
                          isSelected
                            ? "border-ring bg-accent text-foreground"
                            : "border-border bg-background text-muted-foreground hover:text-foreground",
                        )
                        .children(
                          h.span.class("font-medium").children(opt.label),
                          opt.description.length > 0 &&
                            h.span.class("mt-0.5 text-[11px] opacity-75").children(opt.description),
                        );
                    }),
                  ),
                question.allowCustomAnswer &&
                  isPending &&
                  Input(h, {
                    value: selected,
                    size: "sm",
                    onUpdate: (value) =>
                      QuestionCardMessage.UpdatedCustomAnswer({ questionId: question.id, value }),
                  })
                    .attr("placeholder", m(msg("Or type a custom answer…")))
                    .attr("aria-label", question.header || question.question),
              );
          }),
        ),

        isPending &&
          h.div
            .class("mt-4 flex items-center justify-end gap-2 border-t border-border pt-3")
            .children(
              Button(h, {
                variant: "outline",
                size: "compact",
                onPress: QuestionCardMessage.PressedDismiss(),
              }).children(m(msg("Dismiss"))),
              Button(h, {
                variant: "default",
                size: "compact",
                disabled: !hasAnyAnswer,
                focusableWhenDisabled: true,
                onPress: QuestionCardMessage.PressedSubmit(),
              }).children(m(msg("Submit answer"))),
            ),
      );
  },
});
