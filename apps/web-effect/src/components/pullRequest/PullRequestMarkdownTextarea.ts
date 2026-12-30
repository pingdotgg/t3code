import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import type { PullRequestReferenceCandidate } from "@t3tools/contracts/pullRequest";
import {
  debouncedPullRequestCompletionSearch,
  detectPullRequestComposerTrigger,
  insertPullRequestCompletion,
  pullRequestCompletionKey,
  pullRequestCompletions,
  type PullRequestCompletion,
} from "@t3tools/shared/pullRequestComposerTrigger";
import { markdownProseDirection, textDirection } from "@t3tools/shared/textDirection";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, type M } from "gt-i18n";
import { CircleCheck, CircleDot } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { commentEditorKey } from "../../lib/keybindings.ts";
import { LucideIcon, Popover, Textarea } from "../../ui/index.ts";
import { mergeClasses } from "../../ui/internal.ts";
import { SearchPullRequestCompletions } from "./pullRequestListQueries.ts";
import { PullRequestCompletionScope } from "./pullRequestRef.ts";
import { ActorAvatar, PullRequestStateGlyph, pullRequestStateTone } from "./presentation.ts";

const COMPLETION_SUGGESTION_LIMIT = 8;
const COMPLETION_SEARCH_DEBOUNCE = "200 millis";

const Props = Schema.Struct({
  /** The textarea's id, which the suggestion list is placed against. */
  id: Schema.String,
  value: Schema.String,
  scope: Schema.NullOr(PullRequestCompletionScope),
  label: Schema.String,
  placeholder: Schema.optional(Schema.String),
  rows: Schema.Number,
  size: Schema.optional(Schema.Literals(["sm", "default"])),
  monospace: Schema.optional(Schema.Boolean),
  /** apps/web's PR editors: Escape cancels them, so every Escape stays in the box. */
  cancellable: Schema.optional(Schema.Boolean),
});

export const PullRequestMarkdownTextareaEvents = UiSchema.TaggedEnum({
  ChangedValue: { value: Schema.String },
  /** A bare Cmd/Ctrl+Enter the suggestion list did not take. */
  PressedSend: {},
  /** A bare Escape the suggestion list did not take, in a `cancellable` box. */
  PressedCancel: {},
});
export type PullRequestMarkdownTextareaEvents = typeof PullRequestMarkdownTextareaEvents.Type;

const Message = UiSchema.TaggedEnum({
  ChangedText: { value: Schema.String, caret: Schema.NullOr(Schema.Number) },
  MovedCaret: { caret: Schema.NullOr(Schema.Number) },
  FocusedBox: {},
  BlurredBox: {},
  DismissedList: {},
  HighlightedCompletion: { query: Schema.String, index: Schema.Number },
  PickedCompletion: { token: Schema.String },
  PressedSend: {},
  PressedCancel: {},
  /** A held send or a held or modified Escape: claimed so it reaches nothing else, then dropped. */
  HeldKey: {},
  PressedOption: {},
  SettledSearchKey: { key: Schema.NullOr(Schema.String) },
});

const Model = Schema.Struct({
  caret: Schema.NullOr(Schema.Number),
  /** The caret as the box lost focus, which it has again when focus comes back. */
  blurredCaret: Schema.NullOr(Schema.Number),
  dismissedAt: Schema.NullOr(Schema.Number),
  highlight: Schema.Struct({ query: Schema.String, index: Schema.Number }),
  /** apps/web's debounced completion key: what was typed once typing paused. */
  sentKey: Schema.NullOr(Schema.String),
});

const TextareaRef = Html.ref("PullRequestMarkdownTextarea", "textarea");

const triggerOf = (
  props: typeof Props.Type,
  model: Pick<typeof Model.Type, "caret" | "dismissedAt">,
) => {
  if (props.scope === null || model.caret === null) return null;
  const trigger = detectPullRequestComposerTrigger(props.value, model.caret, props.scope);
  return trigger === null || trigger.rangeStart === model.dismissedAt ? null : trigger;
};

const EMPTY_STATE = {
  mention: {
    label: msg("Mention a user"),
    pending: msg("Searching users..."),
    failed: msg("Couldn't search users on the host"),
    none: msg("No matching users"),
  },
  reference: {
    label: msg("Reference an issue or change request"),
    pending: msg("Searching..."),
    failed: msg("Couldn't search the host"),
    none: msg("No matching issues or change requests"),
  },
} as const;

const PullRequestMarkdownTextareaBase = Html.component({
  name: "PullRequestMarkdownTextarea",
  props: Props,
  model: Model,
  message: Message,
  events: PullRequestMarkdownTextareaEvents,
  reads: { i18n: I18n },
  queries: {
    // As apps/web, a new sigil asks the host for its unsearched list at once, which narrows to
    // what is typed; what was typed is searched once typing pauses.
    completions: {
      query: SearchPullRequestCompletions,
      args: ({ props, model }) => {
        const trigger = triggerOf(props, model);
        return props.scope === null || trigger === null
          ? undefined
          : {
              environmentId: props.scope.environmentId,
              projectId: props.scope.projectId,
              sigil: trigger.sigil,
              query: debouncedPullRequestCompletionSearch(trigger, model.sentKey) ?? "",
            };
      },
    },
  },
}).make({
  init: () => ({
    caret: null,
    blurredCaret: null,
    dismissedAt: null,
    highlight: { query: "", index: 0 },
    sentKey: null,
  }),
  update: {
    ChangedText: ($, { value, caret }) =>
      $.evolve({ caret, dismissedAt: null }).emit(
        PullRequestMarkdownTextareaEvents.ChangedValue({ value }),
      ),
    MovedCaret: ($, { caret }) => $.evolve({ caret }),
    // apps/web reads the caret on focus, so a mention the list was not dismissed for lists again.
    FocusedBox: ($) => $.evolve({ caret: $.model.caret ?? $.model.blurredCaret }),
    BlurredBox: ($) => $.evolve({ caret: null, blurredCaret: $.model.caret }),
    DismissedList: ($) => {
      // A press outside can arrive after the blur it caused.
      const trigger = triggerOf($.props, {
        ...$.model,
        caret: $.model.caret ?? $.model.blurredCaret,
      });
      return trigger === null ? $ : $.evolve({ dismissedAt: trigger.rangeStart });
    },
    HighlightedCompletion: ($, highlight) => $.evolve({ highlight }),
    PickedCompletion: ($, { token }) => {
      const trigger = triggerOf($.props, $.model);
      if (trigger === null) return $;
      const next = insertPullRequestCompletion($.props.value, trigger, token);
      // Before `)` or full-width punctuation the caret stays where the mention still triggers; keep the list closed there.
      return $.evolve({
        caret: next.cursor,
        dismissedAt: next.stillTriggers ? trigger.rangeStart : $.model.dismissedAt,
      })
        .emit(PullRequestMarkdownTextareaEvents.ChangedValue({ value: next.text }))
        .run(HtmlCommand.select(TextareaRef, () => Component.noop, { start: next.cursor }));
    },
    PressedSend: ($) => $.emit(PullRequestMarkdownTextareaEvents.PressedSend()),
    PressedCancel: ($) => $.emit(PullRequestMarkdownTextareaEvents.PressedCancel()),
    HeldKey: ($) => $,
    PressedOption: ($) => $,
    SettledSearchKey: ($, { key }) => $.evolve({ sentKey: key }),
  },
  subscriptions: ({ props, model }) => {
    const key = pullRequestCompletionKey(triggerOf(props, model));
    return [
      key !== model.sentKey &&
        Subscription.make("completionSearchKey", key, (typed) =>
          Stream.fromEffect(
            Effect.as(
              Effect.sleep(COMPLETION_SEARCH_DEBOUNCE),
              Message.SettledSearchKey({ key: typed }),
            ),
          ),
        ),
    ];
  },
  view: (h, model) => {
    const props = h.props;
    const m = messagesFor(h.reads.i18n.locale);
    const trigger = triggerOf(props, model);
    const read = h.queries.completions;
    const settling = pullRequestCompletionKey(trigger) !== model.sentKey;
    const options = Option.getOrNull(AsyncResult.value(read));
    const candidates = pullRequestCompletions(trigger, options, COMPLETION_SUGGESTION_LIMIT);
    const activeIndex =
      trigger !== null && model.highlight.query === trigger.query
        ? Math.min(model.highlight.index, Math.max(0, candidates.length - 1))
        : 0;
    const active = trigger === null ? undefined : candidates[activeIndex];
    const listId = `${props.id}-completions`;
    const optionId = (index: number) => `${listId}-${index}`;
    const kind = trigger?.kind ?? "mention";
    const completing = props.scope !== null;

    const textarea = Textarea(h, {
      ...(props.size === undefined ? {} : { size: props.size }),
      monospace: props.monospace,
    })
      .ref(TextareaRef)
      .attr("id", props.id)
      .attr("rows", String(props.rows))
      .attr("aria-label", props.label)
      .attr("placeholder", props.placeholder)
      .attr("dir", markdownProseDirection(props.value))
      .attr("role", completing ? "combobox" : undefined)
      .attr("aria-autocomplete", completing ? "list" : undefined)
      .attr("aria-expanded", completing ? (trigger !== null ? "true" : "false") : undefined)
      .attr("aria-controls", trigger !== null && candidates.length > 0 ? listId : undefined)
      .attr("aria-activedescendant", active === undefined ? undefined : optionId(activeIndex))
      .value(props.value)
      .on("input", ({ value, selectionStart, selectionEnd }) =>
        Message.ChangedText({
          value,
          caret: selectionStart === selectionEnd ? selectionStart : null,
        }),
      )
      .on("selectionchange", ({ selectionStart, selectionEnd }) =>
        Message.MovedCaret({ caret: selectionStart === selectionEnd ? selectionStart : null }),
      )
      .on("focus", () => Message.FocusedBox())
      .on("blur", () => Message.BlurredBox())
      .on(
        "keydown",
        (press) => {
          if (trigger !== null && !press.composing) {
            if (press.key === "Escape") return Message.DismissedList();
            const plain = !press.shift && !press.meta && !press.ctrl && !press.alt;
            if (candidates.length > 0 && plain) {
              if (press.key === "ArrowDown" || press.key === "ArrowUp") {
                const step = press.key === "ArrowDown" ? 1 : -1;
                return Message.HighlightedCompletion({
                  query: trigger.query,
                  index: (activeIndex + step + candidates.length) % candidates.length,
                });
              }
              if ((press.key === "Enter" || press.key === "Tab") && active !== undefined) {
                return Message.PickedCompletion({ token: active.token });
              }
            }
          }
          if (press.composing) return undefined;
          const action = commentEditorKey(press);
          if (action === null || (press.key === "Escape" && props.cancellable !== true)) {
            return undefined;
          }
          return action === "send"
            ? Message.PressedSend()
            : action === "cancel"
              ? Message.PressedCancel()
              : Message.HeldKey();
        },
        { preventDefault: true },
      );

    if (!completing) return textarea;
    return h.div.class("contents").children(
      textarea,
      Popover.Root(h, {
        key: listId,
        props: {
          open: trigger !== null,
          anchor: props.id,
          side: "bottom",
          align: "start",
          modal: false,
          initialFocus: false,
          finalFocus: false,
        },
        onEmit: (event) =>
          event._tag === "RequestedClose" && event.reason === "escape-key"
            ? Message.DismissedList()
            : undefined,
        view: (popover) =>
          h.div.class("contents").children(
            Popover.Content(h, popover, {
              padding: "none",
              popupClass: mergeClasses(
                "p-1.5",
                kind === "reference" ? "w-md max-w-[calc(100vw-2rem)]" : "w-xs",
              ),
              children: [
                h.div
                  .class("contents")
                  // apps/web closes the list on a press outside it, but not on one in the box.
                  .onMount(
                    Popover.TrackOutsidePress(`[id="${props.id}"]`).pipe(
                      Mount.map(() => Message.DismissedList()),
                    ),
                  )
                  .children(
                    candidates.length > 0
                      ? h.div
                          .attr("id", listId)
                          .attr("role", "listbox")
                          .attr("aria-label", m(EMPTY_STATE[kind].label))
                          .children(
                            candidates.map((completion, index) =>
                              h.div
                                .key(completion.token)
                                .attr("id", optionId(index))
                                .attr("role", "option")
                                .attr("aria-selected", index === activeIndex ? "true" : "false")
                                .class(
                                  mergeClasses(
                                    "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                                    index === activeIndex
                                      ? "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
                                      : "",
                                  ),
                                )
                                .on("pointermove", () =>
                                  index === activeIndex
                                    ? undefined
                                    : Message.HighlightedCompletion({
                                        query: trigger?.query ?? "",
                                        index,
                                      }),
                                )
                                // Keeps focus, and the caret, in the textarea.
                                .on("mousedown", () => Message.PressedOption(), {
                                  preventDefault: true,
                                })
                                .on("click", () =>
                                  Message.PickedCompletion({ token: completion.token }),
                                )
                                .children(CompletionRow(h, completion, m)),
                            ),
                          )
                      : h.p
                          .class("px-1 text-xs text-muted-foreground")
                          .children(
                            m(
                              EMPTY_STATE[kind][
                                settling || read.waiting || AsyncResult.isInitial(read)
                                  ? "pending"
                                  : AsyncResult.isFailure(read)
                                    ? "failed"
                                    : "none"
                              ],
                            ),
                          ),
                  ),
              ],
            }),
          ),
      }),
    );
  },
});

function CompletionRow<Msg>(h: Html.H<Msg>, completion: PullRequestCompletion, m: M) {
  if (completion.kind === "mention") {
    const { actor } = completion;
    return [
      ActorAvatar(h, actor, 20),
      h.span.class("truncate font-medium").children(actor.login),
      actor.name && actor.name !== actor.login
        ? h.span
            .attr("dir", "auto")
            .class("min-w-0 truncate text-muted-foreground")
            .children(actor.name)
        : null,
    ];
  }
  const { candidate } = completion;
  return [
    ReferenceStateIcon(h, candidate, m),
    h.span.class("shrink-0 font-medium tabular-nums").children(candidate.reference),
    h.span
      .class("min-w-0 truncate text-muted-foreground")
      .attr("dir", textDirection(candidate.title))
      .children(candidate.title),
  ];
}

function ReferenceStateIcon<Msg>(h: Html.H<Msg>, candidate: PullRequestReferenceCandidate, m: M) {
  if (candidate.kind === "change-request") {
    return PullRequestStateGlyph(h, { state: candidate.state, isDraft: false }, m);
  }
  const open = candidate.state === "open";
  const label = open ? m(msg("Open issue")) : m(msg("Closed issue"));
  return h.span
    .class("inline-flex shrink-0", pullRequestStateTone(open ? "open" : "merged", false))
    .children(LucideIcon(h, open ? CircleDot : CircleCheck, { size: 16, label }));
}

/**
 * apps/web's PullRequestMarkdownTextarea: a markdown textarea for pull request text that completes
 * `@login`, `#123` and GitLab `!123` from the host.
 */
export const PullRequestMarkdownTextarea = PullRequestMarkdownTextareaBase.pipe(
  Component.provide(SearchPullRequestCompletions.layer),
);
