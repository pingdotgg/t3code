import {
  markdownFieldsDirection,
  markdownProseDirection,
  textDirection,
} from "@t3tools/shared/textDirection";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronDown, X } from "lucide";

import type { QuestionProgress } from "../../domain/composer/pendingQuestion.ts";
import { ChatMarkdown } from "../../lib/wordsMarkdown.ts";
import { Button, Kbd, LucideIcon } from "../../ui/index.ts";
import { bannerRootClass } from "./ComposerBanner.ts";
import { ComposerMessage } from "./composerState.ts";

type H = Html.H<ComposerMessage>;

// apps/web ComposerBanner.Row as a button, its Content and Actions, for the question's header.
const HEADER =
  "group/banner-row grid min-h-(--composer-banner-icon-column) w-full min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1 rounded-xl px-4 py-1.5 text-start outline-none hover:bg-foreground/5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring";

const OPTION =
  "group flex w-full items-start gap-2.5 rounded-md bg-transparent py-1.5 ps-2 outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25 sm:ps-1.5";

const CHECKBOX_MARK =
  "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-[.25rem] border border-foreground/55 bg-background not-dark:bg-clip-padding shadow-xs/5 sm:size-4 dark:not-data-checked:bg-input/32 data-checked:shadow-none";

/** apps/web's OptionRadio: ui/radio-group's look on a row that is itself the button. */
const OptionRadio = (h: H, checked: boolean) =>
  h.span
    .attr("aria-hidden", "true")
    .class(
      "relative inline-flex size-4.5 shrink-0 items-center justify-center rounded-full border border-foreground/55 bg-background not-dark:bg-clip-padding sm:size-4 dark:bg-input/32",
      checked ? "shadow-none" : "shadow-xs/5",
    )
    .children(
      checked &&
        h.span.class(
          "-inset-px absolute flex items-center justify-center rounded-full bg-primary before:size-2 before:rounded-full before:bg-primary-foreground sm:before:size-1.5 forced-colors:bg-[Highlight]",
        ),
    );

/** apps/web's CheckboxMark in its contrast variant: a checkbox's look without an input. */
const CheckboxMark = (h: H, checked: boolean) =>
  h.span
    .attr("aria-hidden", "true")
    .attr("data-checked", checked ? "" : undefined)
    .class(CHECKBOX_MARK)
    .children(
      checked &&
        h.span
          .class(
            "-inset-px absolute flex items-center justify-center rounded-[.25rem] bg-primary text-primary-foreground",
          )
          .children(
            h
              .el("svg")
              .attrs({
                viewBox: "0 0 24 24",
                fill: "none",
                stroke: "currentColor",
                "stroke-width": "3",
                "stroke-linecap": "round",
                "stroke-linejoin": "round",
                class: "size-3.5 sm:size-3",
              })
              .children(h.el("path").attrs({ d: "M5.252 12.7 10.2 18.63 18.748 5.37" })),
          ),
    );

/** The open question's picked option, or its first: where focus lands when the question moves on. */
export const QuestionOptionRef = Html.ref("ComposerQuestionOption", "button");

interface QuestionPanelOptions {
  readonly busy: boolean;
  /** The modifier the option keys need, which the answer box's focus adds. */
  readonly shortcutPrefix: string;
  readonly theme: "dark" | "light";
  readonly cwd: string;
}

/** apps/web draws the question and each option's preview with ChatMarkdown, as the timeline does. */
const questionMarkdown = (
  h: H,
  options: QuestionPanelOptions,
  input: { readonly key: string; readonly markdown: string; readonly className: string },
) =>
  ChatMarkdown(h, {
    key: input.key,
    props: {
      markdown: input.markdown,
      theme: options.theme,
      className: `t3-words-markdown t3-chat-markdown ${input.className}`,
      findText: false,
      lineBreaks: true,
      ...(options.cwd.length > 0 ? { cwd: options.cwd, actions: true } : {}),
    },
    // apps/web hosts the panel in FileLinkOpenerContext, so its links open as the chat's do.
    onEmit: (event) => {
      switch (event._tag) {
        case "RequestedOpenFile":
          return ComposerMessage.PressedQuestionFileLink({
            path: event.path,
            line: event.line,
            isDirectory: event.isDirectory,
          });
        case "RequestedOpenInEditor":
          return ComposerMessage.PressedQuestionPath({
            path: event.path,
            line: event.line,
            reveal: false,
          });
        case "RequestedRevealFile":
          return ComposerMessage.PressedQuestionPath({
            path: event.path,
            line: null,
            reveal: true,
          });
      }
      return undefined;
    },
  });

/**
 * apps/web's ComposerPendingUserInputPanel: the open question above the prompt, its header
 * folding the options away, each option a numbered row its digit key also picks.
 */
export function ComposerQuestionPanel(
  h: H,
  m: M,
  progress: QuestionProgress,
  options: QuestionPanelOptions,
) {
  const { pending, question, draft } = progress;
  const collapsed = draft.collapsed === question.id;
  const disabled = options.busy || !pending.canRespond;
  const direction = markdownFieldsDirection(
    pending.questions.flatMap((entry) => [
      entry.header,
      entry.question,
      ...entry.options.flatMap((option) => [option.label, option.description]),
    ]),
  );
  const align = direction === "rtl" ? "text-right" : "text-left";
  const toggleLabel = collapsed
    ? m(msg("Show the question and its options"))
    : m(msg("Hide the question and its options"));
  const dismissLabel = m(msg("Dismiss question without answering"));
  const questionTextId = `composer-question-${question.id}`.replace(/[^\w-]/g, "_");
  return h.div
    .attr("data-slot", "composer-banner")
    .attr("data-composer-banner-surface", "attached")
    .attr("data-composer-banner-width", "fill")
    .attr("data-variant", "info")
    .attr("data-chat-composer-top-drawer", "true")
    .attr("dir", direction)
    .class(bannerRootClass("info", "default"))
    .children(
      h.div.class("flex min-w-0 items-center").children(
        h.button
          .attr("type", "button")
          .attr("title", toggleLabel)
          .attr("aria-expanded", collapsed ? "false" : "true")
          .attr("data-pending-user-input-toggle", collapsed ? "collapsed" : "expanded")
          .class(HEADER)
          .on("click", ComposerMessage.ToggledQuestionOptions())
          .children(
            h.span.class("flex min-w-0 items-center gap-1 ps-2 sm:ps-1.5").children(
              h.span
                .attr("dir", textDirection(question.header))
                .class(
                  "min-w-0 text-muted-foreground",
                  collapsed ? "max-w-1/2 truncate" : "wrap-anywhere",
                )
                .children(question.header),
              collapsed &&
                h.span
                  .attr("aria-hidden", "true")
                  .class("mx-0 inline-block flex-none text-muted-foreground/40")
                  .children("·"),
              collapsed &&
                h.span
                  .attr("dir", markdownProseDirection(question.question))
                  .class("min-w-0 flex-1 truncate text-secondary-label", align)
                  .children(question.question),
            ),
            h.span.class("flex items-center justify-end").children(
              pending.questions.length > 1 &&
                h.span
                  .class(
                    "inline-flex min-w-(--composer-banner-icon-column,1em) flex-none justify-center font-medium text-muted-foreground tabular-nums",
                  )
                  .children(`${draft.index + 1}/${pending.questions.length}`),
              h.span
                .attr("aria-hidden", "true")
                .class("inline-flex size-6 items-center justify-center sm:size-5")
                .children(
                  LucideIcon(h, ChevronDown, { size: 14 }).attr(
                    "class",
                    collapsed ? "size-3.5 rotate-180" : "size-3.5",
                  ),
                ),
            ),
          ),
        pending.dismissible &&
          Button(h, {
            size: "icon-xs",
            variant: "ghost",
            disabled: options.busy,
            onPress: ComposerMessage.PressedDismissQuestion(),
          })
            .attr("aria-label", dismissLabel)
            .attr("title", dismissLabel)
            .attr("data-pending-user-input-dismiss", "")
            .class("me-1 rounded-se-(--composer-banner-corner-top)")
            .children(LucideIcon(h, X, { size: 14 }).attr("class", "size-3.5")),
      ),
      !collapsed &&
        h.div
          .key(`question:${question.id}`)
          .class("flex max-h-[min(24rem,40dvh)] flex-col")
          .children(
            // apps/web: the options get their room first. A longer question shrinks to this
            // height, at most half of the card, and scrolls; a shorter one keeps its own.
            h.div
              .class("flex h-[min(5rem,20dvh)] min-h-0 shrink-999 basis-[content] flex-col")
              .children(
                h.div
                  .class("min-h-0 overflow-y-auto")
                  .attr("aria-keyshortcuts", "Space Shift+Space")
                  .children(
                    h.div
                      .attr("id", questionTextId)
                      .class("min-w-0 ps-6 pe-4 wrap-anywhere sm:ps-5.5")
                      .children(
                        questionMarkdown(h, options, {
                          key: "question",
                          markdown: question.question,
                          className: `pt-0.5 text-foreground/85 ${align}`,
                        }),
                      ),
                  ),
              ),
            h.div
              .class("min-h-0 overflow-y-auto")
              .attr("aria-keyshortcuts", "Space Shift+Space")
              .children(
                h.div.class("min-w-0 ps-6 pe-4 pb-1 wrap-anywhere sm:ps-5.5").children(
                  // Rows span the header's width, so the marks align with the question text and the
                  // number keys sit under the dismiss button.
                  h.div
                    .attr("role", "group")
                    .attr("aria-labelledby", questionTextId)
                    .class("-ms-2 mt-1.5 sm:-ms-1.5")
                    .on("focusin", () => ComposerMessage.FocusedQuestionOptions())
                    .on("focusout", ({ within }) =>
                      within ? undefined : ComposerMessage.LeftQuestionOptions(),
                    )
                    .children(
                      question.options.map((option, index) => {
                        const checked = progress.selected.includes(option.value);
                        const focusTarget =
                          progress.selected.length === 0
                            ? index === 0
                            : option.value === progress.selected[0];
                        const button = h.button
                          .attr("type", "button")
                          .attr("aria-pressed", checked ? "true" : "false")
                          .attr("disabled", disabled ? "" : undefined)
                          .class(
                            OPTION,
                            align,
                            checked ? "text-foreground" : "text-foreground/70 hover:bg-muted/30",
                            disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
                          )
                          .on(
                            "click",
                            ComposerMessage.PickedQuestionOption({ value: option.value }),
                          )
                          .children(
                            // The h-5 slots match the label's line box, so the mark and the key stay
                            // on its first line.
                            h.span
                              .class("pointer-events-none flex h-5 shrink-0 items-center")
                              .children(
                                question.multiSelect
                                  ? CheckboxMark(h, checked)
                                  : OptionRadio(h, checked),
                              ),
                            h.span
                              .class("flex min-w-0 flex-1 flex-col gap-0.5")
                              .children(
                                h.span
                                  .attr("dir", textDirection(option.label))
                                  .class("text-sm font-medium")
                                  .children(option.label),
                                option.description.length > 0 &&
                                  option.description !== option.label &&
                                  h.span
                                    .attr("dir", textDirection(option.description))
                                    .class("text-2xs text-secondary-label")
                                    .children(option.description),
                              ),
                            index < 9 &&
                              h.span
                                .class(
                                  "flex h-5 min-w-7 shrink-0 items-center justify-end sm:min-w-6",
                                )
                                .children(Kbd(h).children(`${options.shortcutPrefix}${index + 1}`)),
                          );
                        return h.div.key(`${question.id}:${option.value}`).children(
                          focusTarget ? button.ref(QuestionOptionRef) : button,
                          // The preview sits outside the button: it can hold links.
                          option.preview !== undefined &&
                            option.preview.length > 0 &&
                            questionMarkdown(h, options, {
                              key: "preview",
                              markdown: option.preview,
                              className: "ps-9 pe-2 pb-1.5 text-xs text-foreground/70 sm:ps-8",
                            }),
                        );
                      }),
                    ),
                ),
              ),
          ),
    );
}
