import type { VoiceMicrophoneEntry } from "@t3tools/contracts";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Html } from "effect/ui/html";

import { messagesFor } from "../../i18n/messages.ts";
import { ComposerMessage, VoiceSetup } from "./composerState.ts";
import { VoiceSetupDialog } from "./ComposerVoice.ts";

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
