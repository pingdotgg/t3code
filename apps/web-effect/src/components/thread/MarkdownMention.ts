import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { Box } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { DEFAULT_LOCALE, messagesFor } from "../../i18n/messages.ts";
import { MARKDOWN_MENTION_TAG } from "../../lib/markdown/mentions.ts";
import { Button, LucideIcon, Popover } from "../../ui/index.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { CHIP, CHIP_ACCENT } from "./userMessageParts.ts";

// apps/web ModelMentionChip and SkillChipPopover: a mention in chat markdown, a chip whose press
// shows its details. The markdown is DOM no view owns, so the chip is `<t3-markdown-mention>`.

const Flag = Schema.Literals(["true", "false"]);

export const MarkdownMentionProps = Schema.Struct({
  kind: Schema.Literals(["model", "skill"]),
  label: Schema.String,
  /** The mention as written, which a copy keeps. */
  source: Schema.String,
  locale: Schema.String,
  providerLabel: Schema.String,
  driver: Schema.String,
  providerDisplayName: Schema.String,
  iconUrl: Schema.String,
  accent: Schema.String,
  description: Schema.String,
  /** The skill's instructions file. */
  path: Schema.String,
  /** The owner opens files: the skill offers View instructions. */
  canOpen: Flag,
});
type MarkdownMentionProps = typeof MarkdownMentionProps.Type;

export const MarkdownMentionEvents = UiSchema.TaggedEnum({
  RequestedSkillInstructions: {},
});

const MarkdownMentionMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  PressedViewInstructions: {},
});

// apps/web ContextChipLabel, which has no width cap of its own.
const LABEL =
  "block min-w-0 self-baseline overflow-x-clip text-ellipsis whitespace-nowrap underline decoration-transparent decoration-1 underline-offset-[0.2em] transition-colors motion-reduce:transition-none [button:hover>&]:decoration-current";

const chipIcon = <M>(h: Html.H<M>, props: MarkdownMentionProps) =>
  props.kind === "skill"
    ? LucideIcon(h, Box)
    : props.iconUrl !== ""
      ? h.img.attr("src", props.iconUrl).attr("alt", "").class("size-[1em] shrink-0 object-contain")
      : h.span
          .class("inline-flex shrink-0 self-center [&>[data-provider-icon]]:size-[1em]!")
          .children(
            ProviderIcon(h, {
              driver: props.driver,
              displayName: props.providerDisplayName,
              size: 14,
            }),
          );

export const MarkdownMention = Html.component({
  name: "MarkdownMention",
  props: MarkdownMentionProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: MarkdownMentionMessage,
  events: MarkdownMentionEvents,
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: () => true }),
    RequestedClose: ($) => $.evolve({ open: () => false }),
    PressedViewInstructions: ($) =>
      $.evolve({ open: () => false }).emit(MarkdownMentionEvents.RequestedSkillInstructions()),
  },
  view: (h, model) => {
    const props = h.props;
    const locale = props.locale || DEFAULT_LOCALE;
    const m = messagesFor(locale);
    const label = props.label;
    const accessible =
      props.kind === "model" ? m(msg`Model ${{ label }}`) : m(msg`Skill ${{ label }}`);
    // apps/web's model chip is neutral, in its provider logo's hue when the logo has one.
    const accent = props.kind === "skill" ? CHIP_ACCENT.skill : CHIP_ACCENT.unresolved;
    return I18n(h, {
      key: "i18n",
      props: { locale },
      view: () =>
        Popover.Root(h, {
          key: "mention",
          props: { open: model.open, side: "top", align: "center" },
          onEmit: Popover.events(h, {
            onOpen: () => MarkdownMentionMessage.RequestedOpen(),
            onClose: () => MarkdownMentionMessage.RequestedClose(),
          }),
          view: (popover) =>
            h.span.class("contents").children(
              popover
                .trigger({
                  element: h.button
                    .class(`${CHIP} ${accent}`)
                    .attr(
                      "style",
                      props.accent === "" ? undefined : `--context-chip-accent:${props.accent}`,
                    )
                    .attr("data-slot", "context-chip")
                    .attr("aria-label", m(msg`${{ label: accessible }}. Show details`))
                    .attr("data-markdown-copy", props.source),
                })
                .children(
                  chipIcon(h, props),
                  h.span.class(LABEL).attr("data-slot", "context-chip-label").children(label),
                ),
              popover.mounted &&
                Popover.Content(h, popover, {
                  padding: "none",
                  popupClass: "w-96 max-w-[calc(100vw-2rem)] px-3 py-2",
                  children: [
                    popover.title(h.h2.class("sr-only")).children(accessible),
                    props.kind === "model"
                      ? h.div
                          .class("space-y-1 p-2 text-sm")
                          .children(
                            h.p.class("font-medium").children(label),
                            h.p.class("text-muted-foreground").children(props.providerLabel),
                            h.p
                              .class("font-mono text-xs text-muted-foreground")
                              .children(props.source),
                          )
                      : h.div.class("space-y-3 p-2 text-sm").children(
                          h.p.class("font-medium").children(label),
                          h.p.children(
                            props.description ||
                              m(msg("No description is available for this skill.")),
                          ),
                          props.canOpen === "true" &&
                            Button(h, {
                              variant: "outline",
                              size: "sm",
                              onPress: MarkdownMentionMessage.PressedViewInstructions(),
                            }).children(m(msg("View instructions"))),
                        ),
                  ],
                }),
            ),
        }),
    });
  },
});

/** Defines `<t3-markdown-mention>` for the app's lifetime; the entry module launches it once. */
export const MarkdownMentionElement = BrowserHost.defineElement(
  MARKDOWN_MENTION_TAG,
  MarkdownMention,
  {
    props: {
      kind: "model",
      label: "",
      source: "",
      locale: "",
      providerLabel: "",
      driver: "",
      providerDisplayName: "",
      iconUrl: "",
      accent: "",
      description: "",
      path: "",
      canOpen: "false",
    },
    attributes: {
      kind: Schema.Literals(["model", "skill"]),
      label: Schema.String,
      source: Schema.String,
      locale: Schema.String,
      providerLabel: Schema.String,
      driver: Schema.String,
      providerDisplayName: Schema.String,
      iconUrl: Schema.String,
      accent: Schema.String,
      description: Schema.String,
      path: Schema.String,
      canOpen: Flag,
    },
  },
);
