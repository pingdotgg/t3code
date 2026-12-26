import type * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";
import * as Schema from "effect/Schema";
import { msg, type M as Messages } from "gt-i18n";

import { Button } from "./Button.ts";
import * as Dialog from "./Dialog.ts";

/** What a confirm dialog asks, already in the reader's language. */
export const Question = Schema.Struct({
  title: Schema.String,
  description: Schema.optional(Schema.String),
  confirmLabel: Schema.optional(Schema.String),
  cancelLabel: Schema.optional(Schema.String),
  destructive: Schema.optional(Schema.Boolean),
});
export type Question = typeof Question.Type;

/**
 * A caller's confirm state. Closing keeps the question with `open: false`, so the dialog's exit
 * transition still has its text; a new question replaces it.
 */
export const State = <S extends Schema.Top>(subject: S) =>
  Schema.NullOr(Schema.Struct({ open: Schema.Boolean, question: Question, subject }));

export const opened = <A>(question: Question, subject: A) => ({
  open: true,
  question,
  subject,
});

export const closed = <S extends { readonly open: boolean } | null>(state: S): S =>
  state === null ? state : { ...state, open: false };

/**
 * apps/web's in-app confirm: an alert dialog the caller owns through `State`. Escape and the
 * backdrop answer no.
 */
export const Root = <M>(
  h: Html.H<M>,
  options: {
    readonly m: Messages;
    readonly state: { readonly open: boolean; readonly question: Question } | null;
    readonly onConfirm: M;
    readonly onCancel: M;
    readonly key?: string | undefined;
    /** Scrolls between the question and the buttons. */
    readonly details?: View.Children<M, never> | null | undefined;
  },
) => {
  const { m, state } = options;
  const question = state?.question;
  return Dialog.AlertRoot(h, {
    key: options.key,
    props: { open: state?.open === true },
    onEmit: Dialog.events(h, { onClose: () => options.onCancel }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(question?.title ?? m(msg("Confirm action"))),
            question?.description === undefined
              ? null
              : Dialog.Description(h, dialog)
                  .class("whitespace-pre-line")
                  .children(question.description),
          ),
          options.details == null ? null : Dialog.Panel(h).children(options.details),
          Dialog.Footer(h).children(
            Button(h, { variant: "outline", onPress: options.onCancel }).children(
              question?.cancelLabel ?? m(msg("Cancel")),
            ),
            Button(h, {
              variant: question?.destructive ? "destructive" : "default",
              onPress: options.onConfirm,
            }).children(question?.confirmLabel ?? m(msg("Confirm"))),
          ),
        ],
      }),
  });
};
