import type { VoiceMicrophoneEntry } from "@t3tools/contracts";
import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { messagesFor } from "../../i18n/messages.ts";
import * as ComposerApiFixtures from "../../services/ComposerApi.test-fixtures.ts";
import { ComposerMessage, VoiceSetup } from "./composerState.ts";
import { SpeechControls, VoiceErrorPill, VoiceSetupDialog } from "./ComposerVoice.ts";

const saved: ReadonlyArray<VoiceMicrophoneEntry> = [
  { kind: "device", deviceId: "usb-mic-1", label: "USB Mic" },
  { kind: "default" },
];

const Host = Html.component({
  name: "VoiceSetupHost",
  props: Schema.Struct({ microphones: VoiceSetup.fields.microphones }),
  model: Schema.Null,
  message: ComposerMessage,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    VoiceSetupDialog(h, {
      setup: {
        open: true,
        inline: false,
        step: "microphone",
        modelId: "model",
        benchmarkTier: "cpu",
        model: null,
        language: null,
        downloading: false,
        catalogFailed: false,
        error: null,
        microphones: h.props.microphones,
      },
      m: messagesFor("en"),
      locale: "en",
      microphones: saved,
    }),
});

it.effect("keeps a saved microphone picked by name before device ids are known", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(Host, { microphones: [] });
    yield* play.expect(HtmlLocator.label("Microphone")).toHaveValue("device:usb-mic-1");
    yield* play.expect(HtmlLocator.role("option", { name: "USB Mic" })).toExist();
    yield* play
      .expect(Locator.text("That microphone is unplugged. Pick another one."))
      .toBeAbsent();
  }).pipe(Effect.provide(TestHost.layer())),
);

const PillHost = Html.component({
  name: "VoicePillHost",
  props: Schema.Struct({ failed: Schema.Boolean }),
  model: Schema.Null,
  message: ComposerMessage,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const m = messagesFor("en");
    return h.props.failed
      ? VoiceErrorPill(h, {
          error: {
            message: "Voice transcription failed. Check the destination in Settings → Voice.",
            code: "transcription-failed",
            recording: "r1",
          },
          m,
          disabled: false,
          size: "compact",
          onDismiss: ComposerMessage.CancelledVoice(),
          onRetry: ComposerMessage.PressedRetryVoice(),
        })
      : SpeechControls(h, {
          voice: "recording",
          error: null,
          m,
          shortcut: null,
          disabled: false,
          size: "compact",
          onStart: ComposerMessage.PressedCommentVoice(),
          onStop: ComposerMessage.PressedFinishVoice(),
          onCancel: ComposerMessage.CancelledVoice(),
          onSkip: ComposerMessage.PressedSkipCleanup(),
        });
  },
});

const pill = Locator.attr("data-slot", "voice-input-pill");

it.effect("a text field's mic becomes an xs Stop while it records, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(PillHost, { failed: false });
    yield* play.expect(pill).toBeAbsent();
    yield* play
      .expect(
        Locator.and(
          HtmlLocator.role("button", { name: "Stop voice input" }),
          Locator.className("size-7"),
        ),
      )
      .toExist();
  }).pipe(Effect.provide(Layer.merge(TestHost.layer(), ComposerApiFixtures.layerMemory))),
);

it.effect("a compact error pill offers Retry for a failed transcription", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(PillHost, { failed: true });
    yield* play.expect(pill).toHaveAttribute("data-size", "compact");
    yield* play
      .expect(
        HtmlLocator.role("status", {
          name: "Voice transcription failed. Check the destination in Settings → Voice.",
        }),
      )
      .toHaveText("Transcription failed");
    yield* play
      .expect(
        Locator.and(
          HtmlLocator.role("button", { name: "Retry transcription" }),
          Locator.className("rounded-full"),
        ),
      )
      .toHaveText("Retry");
  }).pipe(Effect.provide(Layer.merge(TestHost.layer(), ComposerApiFixtures.layerMemory))),
);

it.effect("the error pill's label shows the full error in apps/web's styled tooltip", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(PillHost, { failed: true });
    const message = "Voice transcription failed. Check the destination in Settings → Voice.";
    const status = HtmlLocator.role("status", { name: message });
    // A styled tooltip, not the browser's `title`.
    yield* play.expect(Locator.and(status, Locator.attr("title", message))).toBeAbsent();
    yield* play.fire(status, "focus", { focusVisible: true });
    yield* play.expect(Locator.attr("data-slot", "tooltip-popup")).toHaveText(message);
  }).pipe(Effect.provide(Layer.merge(TestHost.layer(), ComposerApiFixtures.layerMemory))),
);

it.effect("the error label is a plain focusable element, as apps/web's span, not a button", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(PillHost, { failed: true });
    const message = "Voice transcription failed. Check the destination in Settings → Voice.";
    const status = HtmlLocator.role("status", { name: message });
    // Chromium shows a plain element's focus-visible ring after script and pointer focus too;
    // a button's only after the keyboard. An `<a>` without `href` is such a plain element.
    yield* play
      .expect(
        Locator.and(
          status,
          Locator.tag("a"),
          Locator.attr("tabindex", "0"),
          Locator.not(Locator.attr("href")),
          Locator.className("focus-visible:ring-2"),
        ),
      )
      .toExist();
    // Script focus (`HtmlCommand.focus`) takes it and opens the tooltip.
    yield* play.focus(status);
    yield* play.expect(Locator.attr("data-slot", "tooltip-popup")).toHaveText(message);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(TestHost.layer(), TestHtmlHost.layer(), ComposerApiFixtures.layerMemory),
    ),
  ),
);
