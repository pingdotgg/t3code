import { ScopedThreadRef } from "@t3tools/contracts";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Button, Spinner, Tooltip } from "../../ui/index.ts";
import { MountOwnerVoiceLevel, stopGlyph, VoiceErrorPill, voiceStatus } from "./ComposerVoice.ts";
import { VoiceOwner, VoiceOwners } from "./voiceOwners.ts";

const VoiceOwnerIndicatorMessage = UiSchema.TaggedEnum({
  ChangedOwner: { owner: Schema.NullOr(VoiceOwner) },
  PressedOpen: {},
  PressedStop: {},
  PressedSkip: {},
  PressedRetry: {},
  PressedDismiss: {},
});

export const VoiceOwnerIndicatorEvents = UiSchema.TaggedEnum({
  OpenedThread: { thread: ScopedThreadRef },
});

const AskOwner = Command.make(
  "t3/VoiceOwnerIndicator/AskOwner",
  {
    args: { key: Schema.String, request: Schema.Literals(["stop", "cancel", "retry", "skip"]) },
  },
  ({ key, request }) =>
    Effect.gen(function* () {
      const owners = yield* VoiceOwners;
      yield* owners.request(key, request);
      return Component.noop;
    }),
);

/**
 * apps/web's GlobalVoiceInputIndicator: while the draft a dictation records into is off screen,
 * this names it so it can be stopped or returned to.
 */
export const VoiceOwnerIndicator = Html.component({
  name: "VoiceOwnerIndicator",
  props: Schema.Struct({}),
  model: Schema.Struct({ owner: Schema.NullOr(VoiceOwner) }),
  message: VoiceOwnerIndicatorMessage,
  events: VoiceOwnerIndicatorEvents,
  reads: { i18n: I18n },
}).make({
  init: () => ({ owner: null }),
  update: {
    ChangedOwner: ($, { owner }) => $.evolve({ owner: () => owner }),
    PressedOpen: ($) =>
      $.model.owner?.thread == null
        ? $.model
        : $.emit(VoiceOwnerIndicatorEvents.OpenedThread({ thread: $.model.owner.thread })),
    PressedStop: ($) =>
      $.model.owner === null
        ? $.model
        : $.run(AskOwner.make({ key: $.model.owner.key, request: "stop" })),
    PressedSkip: ($) =>
      $.model.owner === null
        ? $.model
        : $.run(AskOwner.make({ key: $.model.owner.key, request: "skip" })),
    PressedRetry: ($) =>
      $.model.owner === null
        ? $.model
        : $.run(AskOwner.make({ key: $.model.owner.key, request: "retry" })),
    PressedDismiss: ($) =>
      $.model.owner === null
        ? $.model
        : $.run(AskOwner.make({ key: $.model.owner.key, request: "cancel" })),
  },
  subscriptions: () => [
    Subscription.make(
      "voice-owner",
      Stream.unwrap(
        Effect.map(VoiceOwners, (owners) =>
          owners.owner.pipe(
            Stream.map((owner) => VoiceOwnerIndicatorMessage.ChangedOwner({ owner })),
          ),
        ),
      ),
    ),
  ],
  view: (h, model) => {
    const owner = model.owner;
    if (
      owner === null ||
      owner.presented ||
      owner.voice === "idle" ||
      owner.voice === "unavailable"
    ) {
      return h.div.attr("hidden", "");
    }
    const m = messagesFor(h.reads.i18n.locale);
    const label = owner.label ?? m(msg("Untitled thread"));
    const recording = owner.voice === "recording";
    const stopLabel = m(msg("Stop voice input"));
    return h.div
      .attr("data-voice-owner-indicator", "")
      .class("pointer-events-none fixed inset-x-0 top-3 z-100 flex justify-center px-4")
      .children(
        h.div
          .class(
            "pointer-events-auto flex max-w-full items-center gap-1 rounded-full bg-popover p-0.5 shadow-lg/5 ring-1 ring-border [-webkit-app-region:no-drag]",
          )
          .children(
            owner.voice === "failed"
              ? Button(h, {
                  variant: "ghost",
                  size: "sm-pill",
                  disabled: owner.thread === null,
                  onPress: VoiceOwnerIndicatorMessage.PressedOpen(),
                })
                  .key("open")
                  .class("min-w-0 shrink")
                  .children(h.span.class("truncate").children(label))
              : // The level is the whole face of the pill; the thread it records into is its tooltip.
                Tooltip.Trigger(h, {
                  key: "tooltip-open",
                  label,
                  render: (trigger) =>
                    trigger(
                      Button(h, {
                        variant: "ghost",
                        size: "sm-pill",
                        disabled: owner.thread === null,
                        onPress: VoiceOwnerIndicatorMessage.PressedOpen(),
                      })
                        .class("shrink-0")
                        .children(
                          h.span.class("sr-only").children(label),
                          h.div
                            .class("h-4 w-16 shrink-0 text-foreground")
                            .onMount(MountOwnerVoiceLevel({})),
                        ),
                    ),
                }),
            owner.error?.code === "no-speech"
              ? h.span
                  .key("no-speech")
                  .attr("role", "status")
                  .class("px-3 text-sm text-muted-foreground")
                  .children(m(msg("No speech heard")))
              : owner.voice === "failed" && owner.error !== null
                ? VoiceErrorPill(h, {
                    error: owner.error,
                    m,
                    disabled: false,
                    onDismiss: VoiceOwnerIndicatorMessage.PressedDismiss(),
                    onRetry: VoiceOwnerIndicatorMessage.PressedRetry(),
                  })
                : recording
                  ? Tooltip.Trigger(h, {
                      key: "tooltip-stop",
                      label: stopLabel,
                      render: (trigger) =>
                        trigger(
                          Button(h, {
                            variant: "ghost",
                            size: "icon-sm-pill",
                            onPress: VoiceOwnerIndicatorMessage.PressedStop(),
                          })
                            .attr("aria-label", stopLabel)
                            .class("shrink-0")
                            .children(stopGlyph(h)),
                        ),
                    })
                  : h.span
                      .key("status")
                      .attr("role", "status")
                      .attr("aria-label", voiceStatus(owner.voice, m) ?? undefined)
                      .class("flex size-8 shrink-0 items-center justify-center sm:size-7")
                      .children(Spinner(h, { size: 14, resolve: m }).attr("aria-hidden", "true")),
            owner.voice === "cleaning" &&
              Button(h, {
                variant: "ghost",
                size: "sm-pill",
                onPress: VoiceOwnerIndicatorMessage.PressedSkip(),
              })
                .key("skip")
                .class("shrink-0")
                .children(m(msg({ context: "verb, skips cleaning up the transcript" })`Skip`)),
          ),
      );
  },
});
