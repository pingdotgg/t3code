import { Mount } from "effect/ui";
import type { Html } from "effect/ui/html";
import type { SpeechStreamText, VoiceMicrophoneEntry } from "@t3tools/contracts";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Check, CircleAlert, Mic, RefreshCw, X } from "lucide";

import * as ComposerApi from "../../services/ComposerApi.ts";
import { Button, Dialog, LucideIcon, NativeSelect, Spinner, Tooltip } from "../../ui/index.ts";
import {
  ComposerMessage,
  type VoiceError,
  type VoiceErrorCode,
  type VoiceSetup,
  type VoiceState,
} from "./composerState.ts";
import { preferredMicrophone } from "../../domain/composer/microphones.ts";

type H = Html.H<ComposerMessage>;

const WAVEFORM_BARS = 24;

const formatElapsed = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/**
 * apps/web's RecordingStatus: the dot, elapsed time and waveform. The mount draws them itself,
 * so microphone levels never pass through the composer's Model; it exists only while recording.
 */
const MountVoiceMeter = Mount.makeStream(
  "t3/ComposerVoiceMeter",
  { args: { starting: Schema.Boolean } },
  (node: HTMLElement, { starting }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const api = yield* ComposerApi.ComposerApi;
        if (typeof document === "undefined") return Stream.empty;
        const reduced =
          typeof matchMedia === "function" &&
          matchMedia("(prefers-reduced-motion: reduce)").matches;
        const dot = document.createElement("span");
        dot.setAttribute("aria-hidden", "true");
        dot.className = `size-2 shrink-0 rounded-full ${starting ? "bg-muted-foreground/40" : "bg-destructive"}`;
        const time = document.createElement("span");
        time.className = "shrink-0 text-xs text-muted-foreground tabular-nums";
        time.textContent = formatElapsed(0);
        const wave = document.createElement("div");
        wave.setAttribute("aria-hidden", "true");
        wave.className =
          "me-1.5 flex h-4 w-16 min-w-0 shrink grow items-center justify-end gap-0.5 overflow-hidden";
        const bars = Array.from({ length: WAVEFORM_BARS }, () => {
          const bar = document.createElement("span");
          bar.className =
            "h-full w-0.5 shrink-0 origin-center rounded-full bg-foreground opacity-35 transition-[transform,opacity] duration-100 ease-out motion-reduce:transition-none";
          bar.style.transform = `scaleY(${reduced ? 0.4 : 0.2})`;
          return bar;
        });
        wave.replaceChildren(...bars);
        node.replaceChildren(dot, time, wave);
        if (starting) return Stream.empty;
        const levels = Array.from({ length: WAVEFORM_BARS }, () => 0);
        const startedAt = performance.now();
        const draw = (level: number) => {
          levels.copyWithin(0, 1);
          levels[WAVEFORM_BARS - 1] = level;
          bars.forEach((bar, index) => {
            const value = levels[index] ?? 0;
            bar.style.opacity = String(0.3 + value * 0.55);
            bar.style.transform = `scaleY(${reduced ? 0.4 : Math.max(0.2, value)})`;
          });
        };
        return Stream.merge(
          api.voice.activity.pipe(
            Stream.map((activity) => activity.level),
            Stream.changes,
            Stream.tap((level) => Effect.sync(() => draw(level))),
          ),
          Stream.tick("250 millis").pipe(
            Stream.tap(() =>
              Effect.sync(() => {
                time.textContent = formatElapsed(
                  Math.floor((performance.now() - startedAt) / 1_000),
                );
              }),
            ),
          ),
        ).pipe(Stream.drain);
      }),
    ),
);

/** apps/web's resolveSpeechPresentation: one short status line per phase. */
export const voiceStatus = (voice: VoiceState, m: M) => {
  switch (voice) {
    case "starting":
      return m(msg("Starting…"));
    case "recording":
      return m(msg({ context: "voice input status" })`Recording`);
    case "transcribing":
      return m(msg("Transcribing…"));
    case "cleaning":
      return m(msg("Cleaning up…"));
    default:
      return null;
  }
};

/**
 * apps/web's VoiceInputPill: the capsule every dictation state renders in. Default matches the
 * composer's send button; compact matches the `xs` buttons of text-field action rows.
 */
const pillShell = <Msg>(h: Html.H<Msg>, size: "default" | "compact", tone: "default" | "error") =>
  h.div
    .attr("data-slot", "voice-input-pill")
    .attr("data-size", size)
    .class(
      "flex min-w-0 items-center gap-1.5 rounded-full p-0.5 ring-1 ring-inset",
      size === "compact"
        ? // Phones give the capsule its own row so the field's buttons stay together below it.
          "h-7 max-sm:order-first max-sm:basis-full sm:h-6"
        : "h-9 max-w-fit grow-[1.5] basis-0 sm:h-8",
      tone === "error"
        ? "bg-destructive/6 text-destructive ring-destructive/24"
        : "bg-muted/48 ring-border",
    );

/**
 * apps/web's ComposerSpeechRecordingPill, in place of the mic while dictation runs. The composer
 * and the Voice settings' model test each pass their own messages.
 */
export const VoicePill = <Msg = ComposerMessage>(
  h: Html.H<Msg>,
  options: {
    readonly voice: VoiceState;
    readonly m: M;
    readonly finishShortcut: string | null;
    readonly size?: "default" | "compact" | undefined;
    readonly onCancel: Msg;
    readonly onFinish: Msg;
    readonly onSkip: Msg;
  },
) => {
  const compact = options.size === "compact";
  const withTooltip = (id: string, label: string, element: Tooltip.TriggerTarget<Msg>) =>
    Tooltip.Trigger(h, {
      key: `tooltip-${id}`,
      label,
      render: (trigger) => trigger(element),
    });
  const { voice, m } = options;
  const status = voiceStatus(voice, m);
  const starting = voice === "starting";
  const recordingLayout = starting || voice === "recording";
  const cancelLabel = m(msg("Cancel voice input"));
  const finishLabel = m(msg("Finish voice input"));
  return pillShell(h, compact ? "compact" : "default", "default")
    .key("voice-pill")
    .children(
      withTooltip(
        "voice-cancel",
        `${cancelLabel} (Esc)`,
        Button(h, {
          variant: "ghost",
          size: compact ? "icon-xs-pill" : "icon-sm-pill",
          onPress: options.onCancel,
        })
          .attr("aria-label", cancelLabel)
          .class("shrink-0")
          .children(LucideIcon(h, X, { size: 16 })),
      ),
      h.div
        .attr("role", "status")
        .attr("aria-live", voice === "recording" ? "off" : "polite")
        .attr("aria-label", status ?? undefined)
        .class(
          "flex min-w-0 flex-1 items-center gap-2 overflow-hidden",
          recordingLayout || voice === "cleaning" ? "" : "pe-2.5",
        )
        .children(
          recordingLayout
            ? [
                starting && h.span.key("sr").class("sr-only").children(status),
                h.div
                  .key(`meter:${voice}`)
                  .class("flex min-w-0 flex-1 items-center gap-2")
                  .onMount(MountVoiceMeter({ starting })),
              ]
            : [
                Spinner(h, { size: 14, resolve: m }).key("spinner").attr("aria-hidden", "true"),
                h.span
                  .key("status")
                  .class("min-w-0 truncate text-sm text-muted-foreground")
                  .children(status),
              ],
        ),
      voice === "cleaning"
        ? Button(h, {
            variant: "ghost",
            size: compact ? "xs-pill" : "sm-pill",
            onPress: options.onSkip,
          })
            .class("shrink-0")
            .children(m(msg({ context: "verb, skips cleaning up the transcript" })`Skip`))
        : recordingLayout
          ? withTooltip(
              "voice-finish",
              options.finishShortcut ? `${finishLabel} (${options.finishShortcut})` : finishLabel,
              Button(h, {
                size: compact ? "icon-xs-pill" : "icon-sm-pill",
                disabled: starting,
                onPress: options.onFinish,
              })
                .attr("aria-label", finishLabel)
                .class("shrink-0")
                .children(
                  starting
                    ? Spinner(h, { size: 14, resolve: m }).attr("aria-hidden", "true")
                    : LucideIcon(h, Check, { size: 16 }),
                ),
            )
          : null,
    );
};

/** apps/web's VOICE_ERROR_LABELS: the pill's short label for each failure. */
const voiceErrorLabel = (code: VoiceErrorCode | null, m: M) => {
  switch (code) {
    case "microphone-blocked":
      return m(msg("Mic blocked"));
    case "start-failed":
      return m(msg("Couldn’t start"));
    case "language-unsupported":
      return m(msg("Language unsupported"));
    case "unavailable":
      return m(msg("Voice input unavailable"));
    case "transcription-failed":
      return m(msg("Transcription failed"));
    case "no-speech":
      return m(msg("No speech heard"));
    case null:
      return m(msg("Voice input failed"));
  }
};

/**
 * apps/web's VoiceInputErrorPill, in place of the mic after a dictation fails. A failed
 * transcription offers Retry, which transcribes the kept recording again; anything else
 * offers Record again.
 */
export const VoiceErrorPill = (
  h: H,
  options: {
    readonly error: VoiceError;
    readonly m: M;
    readonly disabled: boolean;
    readonly size?: "default" | "compact" | undefined;
  },
) => {
  const { error, m } = options;
  const compact = options.size === "compact";
  const message = m(error.message);
  const dismissLabel = m(msg("Dismiss voice input error"));
  const action =
    error.code === "transcription-failed"
      ? {
          label: m(msg("Retry transcription")),
          text: m(msg({ context: "verb, retries transcription" })`Retry`),
        }
      : { label: m(msg("Record again")), text: m(msg("Record again")) };
  return pillShell(h, compact ? "compact" : "default", "error")
    .key("voice-error-pill")
    .children(
      Tooltip.Trigger(h, {
        key: "tooltip-voice-dismiss",
        label: m(msg`Dismiss (${{ shortcut: "Esc" }})`),
        render: (trigger) =>
          trigger(
            Button(h, {
              variant: "ghost",
              size: compact ? "icon-xs-pill" : "icon-sm-pill",
              onPress: ComposerMessage.CancelledVoice(),
            })
              .attr("aria-label", dismissLabel)
              .class("shrink-0")
              .on("pointerdown", () => undefined, { preventDefault: "always" })
              .children(LucideIcon(h, X, { size: 16 })),
          ),
      }),
      // apps/web's focusable status span under SharedTooltipTrigger. The kit's tooltip trigger
      // must be a button or link; an `<a>` without `href` is a plain element like that span, so
      // Chromium shows its focus-visible ring after pointer and script focus too, as a button won't.
      Tooltip.Trigger(h, {
        key: "tooltip-voice-error",
        label: message,
        render: (trigger) =>
          trigger(
            h.a
              .attr("tabindex", "0")
              .attr("role", "status")
              .attr("aria-label", message)
              .class(
                "flex min-w-0 cursor-default items-center gap-1.5 rounded-sm text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              ),
          ).children(
            LucideIcon(h, CircleAlert, { size: 14 })
              .attr("aria-hidden", "true")
              .attr("class", "size-3.5 shrink-0"),
            h.span.class("truncate").children(voiceErrorLabel(error.code, m)),
          ),
      }),
      Button(h, {
        variant: "outline",
        size: compact ? "xs-pill" : "sm-pill",
        disabled: options.disabled,
        onPress: ComposerMessage.PressedRetryVoice(),
      })
        .attr("aria-label", action.label)
        .class("ms-auto shrink-0")
        .on("pointerdown", () => undefined, { preventDefault: "always" })
        .children(action.text),
    );
};

/** apps/web's live transcription box: committed text, then the still-changing tail. */
export const LiveTranscript = (h: H, preview: SpeechStreamText, m: M) =>
  // column-reverse pins the scroll to the bottom; the single inner div keeps the text in order.
  h.div
    .attr("aria-label", m(msg("Live transcription")))
    .class(
      "mx-3 mb-3 flex max-h-32 flex-col-reverse overflow-y-auto rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap sm:mx-4",
    )
    .children(
      h.div.children(
        h.span.children(preview.committed),
        h.span.class("text-muted-foreground").children(preview.tentative),
      ),
    );

const languageLabel = (code: string, locale: string) => {
  try {
    return new Intl.DisplayNames([locale], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
};

const ModelStep = (h: H, setup: VoiceSetup, m: M, locale: string) => {
  const model = setup.model;
  const progress =
    model?.downloaded === null || model === null
      ? null
      : speechModelDownloadPercent(model.downloaded, model.size);
  return h.section.class("space-y-3 text-sm").children(
    model !== null
      ? h.div
          .key("model")
          .class("space-y-3 rounded-lg border border-border/70 bg-card/60 p-3")
          .children(
            h.div
              .class("flex items-baseline justify-between gap-3")
              .children(
                h.h3.class("min-w-0 truncate font-medium").children(model.name),
                h.span
                  .class("shrink-0 text-xs text-muted-foreground tabular-nums")
                  .children(m(msg`${{ size: Math.round(model.size / 1024 / 1024) }} MB`)),
              ),
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                model.recommended && setup.language !== null
                  ? m(
                      msg`Recommended for ${{ languageName: languageLabel(setup.language, locale) }}. Includes a 1.2 MB silence detector.`,
                    )
                  : m(msg("Includes a 1.2 MB silence detector.")),
              ),
            setup.downloading &&
              h.div
                .attr("role", "status")
                .class("space-y-1.5")
                .children(
                  h.div
                    .attr("role", "progressbar")
                    .attr("aria-label", m(msg("Speech model download progress")))
                    .attr("aria-valuemin", "0")
                    .attr("aria-valuemax", "100")
                    .attr("aria-valuenow", progress === null ? undefined : String(progress))
                    .class("h-1 overflow-hidden rounded-full bg-muted")
                    .children(
                      h.div
                        .class("h-full bg-primary transition-[width] duration-200")
                        .style({ width: `${progress ?? 0}%` }),
                    ),
                  h.p
                    .class("text-xs text-muted-foreground tabular-nums")
                    .children(
                      model.verifying
                        ? m(msg("Verifying…"))
                        : progress === null
                          ? m(msg("Starting download…"))
                          : m(msg`${{ progress }}% downloaded`),
                    ),
                ),
          )
      : setup.error === null
        ? h.p
            .key("loading")
            .attr("role", "status")
            .class("text-muted-foreground")
            .children(m(msg("Loading transcription models…")))
        : null,
    setup.error !== null &&
      h.p
        .key("error")
        .attr("role", "alert")
        .class("flex items-start gap-1.5 text-destructive")
        .children(
          LucideIcon(h, CircleAlert, { size: 14 }).attr("class", "mt-0.5 size-3.5 shrink-0"),
          m(setup.error),
        ),
  );
};

const MicrophoneStep = (
  h: H,
  setup: VoiceSetup,
  m: M,
  order: ReadonlyArray<VoiceMicrophoneEntry>,
) => {
  // apps/web: until the browser reports device ids, the saved entry stays picked under its name.
  const entry = preferredMicrophone(order, setup.microphones);
  const selected = entry.kind === "device" ? entry.deviceId : "";
  const selectedDevice = setup.microphones.find((device) => device.deviceId === selected);
  const options = [
    { value: "system-default", label: m(msg("System default")) },
    ...(entry.kind === "device" && selected !== "" && selectedDevice === undefined
      ? [{ value: `device:${selected}`, label: entry.label || m(msg("Saved microphone")) }]
      : []),
    ...setup.microphones.map((device) => ({
      value: `device:${device.deviceId}`,
      label: device.label || device.deviceId,
    })),
  ];
  return h.section.class("space-y-2 text-sm").children(
    h.div.class("flex items-center gap-2").children(
      LucideIcon(h, Mic, { size: 14 }).attr("class", "size-3.5 shrink-0 text-muted-foreground"),
      NativeSelect(h, {
        label: m(msg("Microphone")),
        value: selected ? `device:${selected}` : "system-default",
        options,
        size: "sm",
        onChange: (value) => {
          const deviceId = value.slice("device:".length);
          return ComposerMessage.PickedVoiceMicrophone({
            entry:
              value === "system-default" || deviceId === "default"
                ? { kind: "default" }
                : {
                    kind: "device",
                    deviceId,
                    label: setup.microphones.find((d) => d.deviceId === deviceId)?.label ?? "",
                  },
          });
        },
      }),
      Button(h, {
        variant: "ghost",
        size: "icon-sm",
        onPress: ComposerMessage.PressedRefreshVoiceMicrophones(),
      })
        .attr("aria-label", m(msg("Refresh microphones")))
        .children(LucideIcon(h, RefreshCw, { size: 14 })),
    ),
  );
};

/** apps/web's VoiceInputSetup: download a speech model once, then pick a microphone. */
export const VoiceSetupDialog = (
  h: H,
  options: {
    readonly setup: VoiceSetup;
    readonly m: M;
    readonly locale: string;
    readonly microphones: ReadonlyArray<VoiceMicrophoneEntry>;
  },
) => {
  const { setup, m } = options;
  const modelStep = setup.step === "model";
  return Dialog.Root(h, {
    key: "voice-setup",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => ComposerMessage.DismissedVoiceSetup() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              modelStep ? m(msg("Set up voice input")) : m(msg("Voice input is ready")),
            ),
            Dialog.Description(h, dialog).children(
              modelStep
                ? m(
                    msg(
                      "Download a speech model once. Your audio is transcribed on your transcription environment.",
                    ),
                  )
                : m(msg("Pick a microphone, then start talking.")),
            ),
          ),
          Dialog.Panel(h).children(
            modelStep
              ? ModelStep(h, setup, m, options.locale)
              : MicrophoneStep(h, setup, m, options.microphones),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "ghost",
              onPress: ComposerMessage.PressedOpenVoiceSettings({
                section: modelStep ? "models" : "voice",
              }),
            })
              .class("sm:me-auto")
              .children(
                modelStep
                  ? setup.model !== null
                    ? m(msg("Other models"))
                    : m(msg("Choose a model"))
                  : m(msg("Voice settings")),
              ),
            modelStep
              ? [
                  setup.catalogFailed &&
                    Button(h, { onPress: ComposerMessage.PressedRetryVoiceModels() })
                      .key("retry")
                      .children(m(msg("Retry loading models"))),
                  setup.downloading &&
                    Button(h, {
                      variant: "outline",
                      onPress: ComposerMessage.PressedCancelVoiceModelDownload(),
                    })
                      .key("cancel")
                      .children(m(msg("Cancel download"))),
                  setup.model !== null &&
                    Button(h, {
                      disabled: setup.downloading,
                      onPress: ComposerMessage.PressedDownloadVoiceModel(),
                    })
                      .key("download")
                      .children(
                        setup.downloading
                          ? m(msg("Downloading…"))
                          : setup.error !== null
                            ? m(msg("Try again"))
                            : m(msg("Download model")),
                      ),
                ]
              : Button(h, { onPress: ComposerMessage.PressedStartDictating() })
                  .key("start")
                  .children(LucideIcon(h, Mic, { size: 16 }), m(msg("Start dictating"))),
          ),
        ],
      }),
  });
};
