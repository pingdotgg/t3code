import * as Mount from "effect/ui/Mount";
import type * as Html from "effect/ui/html/Html";
import type { VoiceMicrophoneEntry } from "@t3tools/contracts/settings";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { CircleAlert, Mic, RefreshCw, X } from "lucide";

import * as ComposerApi from "../../services/ComposerApi.ts";
import type { VoiceActivity } from "../../services/ComposerApi.ts";
import {
  Button,
  buttonClass,
  Dialog,
  LinkButton,
  LucideIcon,
  NativeSelect,
  Spinner,
  Tooltip,
} from "../../ui/index.ts";
import {
  ComposerMessage,
  type VoiceError,
  type VoiceErrorCode,
  type VoiceSetup,
  type VoiceState,
} from "./composerState.ts";
import { preferredMicrophone } from "../../domain/composer/microphones.ts";
import { VoiceOwners } from "./voiceOwners.ts";
import { AppRoute } from "../../routes.ts";

type H = Html.H<ComposerMessage>;

const LEVEL_HISTORY = 512;
const BAR_WIDTH = 2;
const BAR_PITCH = 5;
const MIN_BAR_HEIGHT = 2;
// Ordinary speech sits low on the meter's scale, so the gain and curve lift it to fill the row.
const LEVEL_GAIN = 2.5;
const LEVEL_CURVE = 0.75;
// Fractions of the row over which bars fade in from the oldest end and out at the newest.
const OLD_EDGE_FADE = 0.28;
const NEW_EDGE_FADE = 0.06;
// The symmetric row: one bar per 4px, and a fixed height under reduced motion.
const SYMMETRIC_BAR_PITCH = 4;
const SYMMETRIC_STILL_HEIGHT = 7;

/**
 * apps/web's voice level capsule surface, shared by the meter above the composer and the
 * window-wide indicator: an opaque tint of the text color over the background, a hairline edge and
 * a soft shadow, so it reads the same in every theme.
 */
export const VOICE_LEVEL_PILL_SURFACE =
  "bg-[color-mix(in_srgb,var(--foreground)_4.6%,var(--background))] text-foreground shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--foreground)_10%,transparent),0_2px_8px_#0001]";

/**
 * The capsule's level row: bars that taper toward its round ends and fade out just before them,
 * growing in once when it appears. Draw it `symmetric`, with a width.
 */
export const VOICE_LEVEL_PILL_METER =
  "h-[22px] shrink-0 [mask-image:linear-gradient(90deg,transparent,#000_15%,#000_85%,transparent)] motion-safe:animate-voice-level-in";

/**
 * apps/web's VoiceLevelLine: one row of thin bars scrolling the microphone level across its width,
 * in the text color it inherits. It draws on each level, never on a timer, and never passes the
 * levels through the composer's Model. `symmetric` tapers the bars toward both ends, as a capsule.
 */
const drawVoiceLevel = (
  node: HTMLElement,
  activity: Stream.Stream<VoiceActivity>,
  symmetric: boolean,
) =>
  Stream.unwrap(
    Effect.sync(() => {
      const view = node.ownerDocument.defaultView;
      if (view === null) return Stream.empty;
      const canvas = node.ownerDocument.createElement("canvas");
      canvas.setAttribute("aria-hidden", "true");
      canvas.className = "block h-full w-full min-w-0";
      node.replaceChildren(canvas);
      const context = canvas.getContext("2d");
      if (context === null) return Stream.empty;
      const reduced = view.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const history = new Float32Array(LEVEL_HISTORY);
      let seen: number | null = null;
      const lift = (level: number) => Math.min(1, Math.max(0, level) * LEVEL_GAIN) ** LEVEL_CURVE;
      const draw = () => {
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        const scale = view.devicePixelRatio || 1;
        if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
        if (canvas.height !== Math.round(height * scale)) {
          canvas.height = Math.round(height * scale);
        }
        context.setTransform(scale, 0, 0, scale, 0, 0);
        context.clearRect(0, 0, width, height);
        context.fillStyle = view.getComputedStyle(canvas).color;
        const bars = symmetric
          ? // An odd count puts one bar on the center line.
            2 * Math.floor(width / (2 * SYMMETRIC_BAR_PITCH)) + 1
          : Math.max(1, Math.floor((width + BAR_PITCH - BAR_WIDTH) / BAR_PITCH));
        const current = lift(history[LEVEL_HISTORY - 1] ?? 0);
        // Hairlines on a high density screen read thinner, so the bars widen a touch there.
        const symmetricBarWidth = scale < 2 ? BAR_WIDTH : 2.15;
        for (let bar = 0; bar < bars; bar++) {
          // Reduced motion holds every bar still and lets only its opacity follow the voice.
          const level = reduced ? 0.4 : lift(history[LEVEL_HISTORY - bars + bar] ?? 0);
          const position = bars > 1 ? bar / (bars - 1) : 1;
          if (symmetric) {
            // 0 at either end, 1 at the center: the bars shorten toward the capsule's rounded ends.
            const center = Math.max(0, 1 - Math.abs(2 * position - 1));
            const barHeight = reduced
              ? SYMMETRIC_STILL_HEIGHT
              : MIN_BAR_HEIGHT + (height - 3) * level * (0.33 + 0.67 * Math.sqrt(center));
            context.globalAlpha = 0.28 + 0.72 * (reduced ? current : level);
            // Bars sit on whole device pixels so they stay crisp.
            const x = Math.round(position * (width - symmetricBarWidth) * scale) / scale;
            context.beginPath();
            context.roundRect(
              x,
              (height - barHeight) / 2,
              symmetricBarWidth,
              barHeight,
              symmetricBarWidth / 2,
            );
            context.fill();
            continue;
          }
          const barHeight = Math.max(MIN_BAR_HEIGHT, level * height);
          const edge = Math.min(1, position / OLD_EDGE_FADE, (1 - position) / NEW_EDGE_FADE);
          context.globalAlpha = (reduced ? 0.3 + current * 0.6 : 0.4 + level * 0.6) * edge;
          context.beginPath();
          context.roundRect(bar * BAR_PITCH, (height - barHeight) / 2, BAR_WIDTH, barHeight, 1);
          context.fill();
        }
      };
      draw();
      return activity.pipe(
        Stream.tap((activity) =>
          Effect.sync(() => {
            if (seen === null || activity.levels === seen) {
              seen = activity.levels;
              return;
            }
            seen = activity.levels;
            history.copyWithin(0, 1);
            history[LEVEL_HISTORY - 1] = activity.level;
            draw();
          }),
        ),
        Stream.drain,
      );
    }),
  );

const MountVoiceLevel = Mount.makeStream(
  "t3/ComposerVoiceLevel",
  { args: { symmetric: Schema.Boolean } },
  (node: HTMLElement, { symmetric }) =>
    Stream.unwrap(
      Effect.map(ComposerApi.ComposerApi, (api) =>
        drawVoiceLevel(node, api.voice.activity, symmetric),
      ),
    ),
);

/** apps/web's ComposerDictationLevel bars, sized by `className`; dimmed once recording stops. */
export const VoiceLevelBars = <Msg>(h: Html.H<Msg>, className: string, live: boolean) =>
  h.div
    .class("text-foreground", className, live ? "" : "opacity-50")
    .onMount(MountVoiceLevel({ symmetric: false }));

/** The level of the dictation under way, wherever its draft is, for the off-screen indicator. */
export const MountOwnerVoiceLevel = Mount.makeStream(
  "t3/VoiceOwnerLevel",
  { args: {} },
  (node: HTMLElement) =>
    Stream.unwrap(Effect.map(VoiceOwners, (owners) => drawVoiceLevel(node, owners.activity, true))),
);

/**
 * apps/web's ComposerDictationLevelPill: the short meter that floats above the composer while it
 * records, so the draft stays readable and editable.
 */
export const VoiceLevelPill = <Msg>(h: Html.H<Msg>, live: boolean) =>
  h.div
    .key("dictation-pill")
    .attr("data-chat-composer-dictation-pill", "true")
    // Clears the Scroll to end button when it shows in the same spot.
    .class(
      "pointer-events-none absolute inset-x-0 bottom-full z-20 mb-2 flex justify-center group-has-data-[scroll-to-end]/thread-view:mb-12",
    )
    .children(
      h.div
        .class(
          VOICE_LEVEL_PILL_SURFACE,
          "flex h-8 items-center rounded-full px-0.75",
          // Rises into place from the composer below it.
          "origin-bottom transition-[opacity,translate,scale] duration-260 ease-out starting:translate-y-[3px] starting:scale-94 starting:opacity-0 motion-reduce:transition-none",
        )
        .children(
          h.div
            .class(VOICE_LEVEL_PILL_METER, "mx-0.5 w-48", live ? "" : "opacity-50")
            .onMount(MountVoiceLevel({ symmetric: true })),
        ),
    );

/** apps/web's StopGlyph: the recording-stop square, the composer's Interrupt shape. */
export const stopGlyph = <Msg>(h: Html.H<Msg>, tone: "destructive" | "current" = "destructive") =>
  h.span
    .attr("aria-hidden", "true")
    .class("block size-2 rounded-[2px]", tone === "current" ? "bg-current" : "bg-destructive");

/** A first-use model download's progress, while it runs beside the mic. */
interface VoiceDownload {
  readonly downloaded: number | null;
  readonly total: number;
}

/** apps/web's preparing status: the download's percent, or Starting… before it reports. */
const downloadStatus = (download: VoiceDownload, m: M) =>
  download.downloaded === null
    ? m(msg("Starting…"))
    : m(
        msg`Downloading model ${{
          percent: speechModelDownloadPercent(download.downloaded, Math.max(1, download.total)),
        }}%`,
      );

/**
 * apps/web's ComposerSpeechButton: the one dictation control. A mic that becomes Stop while it
 * records, and a spinner while dictation starts or the transcript is on its way; it never moves.
 */
export const DictationControl = <Msg = ComposerMessage>(
  h: Html.H<Msg>,
  options: {
    readonly voice: VoiceState;
    readonly error: VoiceError | null;
    readonly m: M;
    readonly shortcut: string | null;
    readonly disabled: boolean;
    readonly buttonClass: string;
    readonly onStart: Msg;
    readonly onStop: Msg;
    /** The pointer or focus reached the idle mic, so the model can load before a press. */
    readonly onPrewarm?: Msg | undefined;
    /** A first-use model download beside the mic, which waits as a spinner until it ends. */
    readonly download?: VoiceDownload | null | undefined;
    /** apps/web's raw audio: the press records audio for the model instead of dictating. */
    readonly rawAudio?: boolean | undefined;
  },
) => {
  const { voice, m } = options;
  const rawAudio = options.rawAudio === true;
  const download = rawAudio ? null : (options.download ?? null);
  const recording = voice === "recording";
  // With its notice floating, a failed dictation leaves the mic ready to record again.
  const idle = (voice === "idle" || voice === "failed") && download === null;
  // A failed transcription keeps its audio, so the next press retries it instead of recording.
  const retries = !rawAudio && voice === "failed" && options.error?.code === "transcription-failed";
  const label = idle
    ? retries
      ? m(msg("Retry transcription"))
      : rawAudio
        ? m(msg("Record audio"))
        : m(msg("Start voice input"))
    : recording
      ? m(msg("Stop voice input"))
      : voice === "transcribing" && rawAudio
        ? m(msg("Saving…"))
        : download !== null
          ? downloadStatus(download, m)
          : (voiceStatus(voice, m) ?? "");
  const busy = !idle && !recording;
  const button = h.button
    .attr("type", "button")
    .attr("aria-label", label)
    .attr("aria-busy", busy ? "true" : undefined)
    .attr("aria-disabled", busy ? "true" : undefined)
    .attr("disabled", idle && options.disabled ? "" : undefined)
    .class(options.buttonClass, "disabled:pointer-events-none disabled:opacity-64")
    .on("pointerdown", () => undefined, { preventDefault: "always" })
    .children(
      idle
        ? LucideIcon(h, Mic, { size: 16 }).attr("class", "pointer-events-none size-4 shrink-0")
        : recording
          ? stopGlyph(h)
          : Spinner(h, { size: 14, resolve: m }).attr("aria-hidden", "true"),
    );
  return Tooltip.Trigger(h, {
    key: "tooltip-voice",
    label: h.div.children(
      h.div.children(
        (idle || recording) && options.shortcut ? `${label} (${options.shortcut})` : label,
      ),
      recording && h.div.children(m(msg("Esc discards the recording"))),
    ),
    render: (trigger) =>
      trigger(
        busy
          ? button
          : voice === "idle" && download === null && options.onPrewarm !== undefined
            ? button
                .on("click", options.onStart)
                .on("pointerenter", options.onPrewarm)
                .on("focus", options.onPrewarm)
            : button.on("click", recording ? options.onStop : options.onStart),
      ),
  });
};

/**
 * apps/web's ComposerSpeechNotice: what dictation has to say while its control stays put, a
 * failure and how to recover or transcript cleanup with Skip, floating above the control.
 */
export const DictationNotice = (
  h: H,
  options: {
    readonly voice: VoiceState;
    readonly error: VoiceError | null;
    readonly m: M;
    readonly disabled: boolean;
    readonly download?: VoiceDownload | null | undefined;
  },
) => {
  const { m } = options;
  const download = options.download ?? null;
  const content =
    download !== null && (options.voice === "idle" || options.voice === "failed")
      ? DownloadPill(h, download, m)
      : options.error?.code === "no-speech"
        ? QuietNoSpeech(h, m)
        : options.error !== null
          ? VoiceErrorPill(h, {
              error: options.error,
              m,
              disabled: options.disabled,
              onDismiss: ComposerMessage.CancelledVoice(),
              onRetry: ComposerMessage.PressedRetryVoice(),
            })
          : options.voice === "cleaning"
            ? pillShell(h, "default", "default")
                .key("voice-cleaning")
                .children(
                  h.div
                    .attr("role", "status")
                    .class("flex min-w-0 items-center gap-2 ps-3")
                    .children(
                      Spinner(h, { size: 14, resolve: m }).attr("aria-hidden", "true"),
                      h.span
                        .class("min-w-0 truncate text-sm text-muted-foreground")
                        .children(voiceStatus("cleaning", m)),
                    ),
                  Button(h, {
                    variant: "ghost",
                    size: "sm-pill",
                    onPress: ComposerMessage.PressedSkipCleanup(),
                  })
                    .class("shrink-0")
                    .on("pointerdown", () => undefined, { preventDefault: "always" })
                    .children(m(msg({ context: "verb, skips cleaning up the transcript" })`Skip`)),
                )
            : null;
  return content === null
    ? null
    : h.span
        .key("voice-notice")
        .class("absolute end-0 bottom-full z-20 mb-2 w-max max-w-[min(22rem,100%)]")
        // The capsules are translucent; this backs them so text under the notice does not show.
        .children(h.div.class("rounded-full bg-popover shadow-lg").children(content));
};

/**
 * apps/web's ComposerSpeechControls beside a text field: a failure's pill in place of the mic,
 * otherwise Skip while the transcript is cleaned up and the mic that becomes Stop.
 */
export const SpeechControls = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly voice: VoiceState;
    readonly error: VoiceError | null;
    readonly m: M;
    readonly shortcut: string | null;
    readonly disabled: boolean;
    readonly size: "default" | "compact";
    readonly onStart: Msg;
    readonly onStop: Msg;
    readonly onCancel: Msg;
    readonly onSkip: Msg;
    readonly onPrewarm?: Msg | undefined;
  },
) => {
  const { m } = options;
  const compact = options.size === "compact";
  if (options.voice === "failed" && options.error !== null) {
    return VoiceErrorPill(h, {
      error: options.error,
      m,
      disabled: options.disabled,
      size: options.size,
      onDismiss: options.onCancel,
      onRetry: options.onStart,
    });
  }
  return h.span
    .key("speech-controls")
    .class("flex shrink-0 items-center gap-1")
    .children(
      options.voice === "cleaning" &&
        Button(h, {
          variant: "ghost",
          size: compact ? "xs-pill" : "sm-pill",
          onPress: options.onSkip,
        })
          .class("shrink-0")
          .on("pointerdown", () => undefined, { preventDefault: "always" })
          .children(m(msg({ context: "verb, skips cleaning up the transcript" })`Skip`)),
      DictationControl(h, {
        voice: options.voice,
        error: options.error,
        m,
        shortcut: options.shortcut,
        disabled: options.disabled,
        buttonClass: buttonClass({ variant: "ghost", size: compact ? "icon-xs" : "icon-sm" }),
        onStart: options.onStart,
        onStop: options.onStop,
        onPrewarm: options.onPrewarm,
      }),
    );
};

/**
 * apps/web's useQuietNoSpeech note: silence is not a failure, so it reads quietly and clears
 * itself after a moment.
 */
export const QuietNoSpeech = <Msg>(h: Html.H<Msg>, m: M) =>
  pillShell(h, "default", "default")
    .key("voice-no-speech")
    .children(
      h.span
        .attr("role", "status")
        .class("px-3 text-sm text-muted-foreground")
        .children(m(msg("No speech heard"))),
    );

/** How long apps/web's "No speech heard" note stays. */
export const QUIET_NO_SPEECH_MS = 2_500;

/** apps/web's ComposerSpeechDownload: a first-use model download, with its cancel. */
const DownloadPill = (h: H, download: VoiceDownload, m: M) => {
  const cancelLabel = m(msg("Cancel download"));
  return pillShell(h, "default", "default")
    .key("voice-download")
    .children(
      Tooltip.Trigger(h, {
        key: "tooltip-voice-download-cancel",
        label: cancelLabel,
        render: (trigger) =>
          trigger(
            Button(h, {
              variant: "ghost",
              size: "icon-sm-pill",
              onPress: ComposerMessage.PressedCancelVoiceModelDownload(),
            })
              .attr("aria-label", cancelLabel)
              .class("shrink-0")
              .on("pointerdown", () => undefined, { preventDefault: "always" })
              .children(LucideIcon(h, X, { size: 16 })),
          ),
      }),
      h.div
        .attr("role", "status")
        .class("flex min-w-0 items-center gap-2 pe-2.5")
        .children(
          Spinner(h, { size: 14, resolve: m }).attr("aria-hidden", "true"),
          h.span
            .class("min-w-0 truncate text-sm text-muted-foreground")
            .children(downloadStatus(download, m)),
        ),
    );
};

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

/** apps/web's VOICE_ERROR_LABELS: the pill's short label for each failure. */
const voiceErrorLabel = (code: VoiceErrorCode | null, m: M) => {
  switch (code) {
    case "microphone-blocked":
      return m(msg("Mic blocked"));
    case "microphone-missing":
      return m(msg("No mic found"));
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
    case "microphone-failed":
      return m(msg("Mic failed"));
    case "microphone-disconnected":
      return m(msg("Mic disconnected"));
    case null:
      return m(msg("Voice input failed"));
  }
};

/**
 * apps/web's VoiceInputErrorPill, in place of the mic after a dictation fails. A failed
 * transcription offers Retry, which transcribes the kept recording again; anything else
 * offers Record again.
 */
export const VoiceErrorPill = <Msg = ComposerMessage>(
  h: Html.H<Msg>,
  options: {
    readonly error: VoiceError;
    readonly m: M;
    readonly disabled: boolean;
    readonly size?: "default" | "compact" | undefined;
    readonly onDismiss: Msg;
    readonly onRetry: Msg;
  },
) => {
  const { error, m } = options;
  const compact = options.size === "compact";
  const message = m(error.message);
  const dismissLabel = m(msg("Dismiss voice input error"));
  // apps/web's "settings" error action: a missing microphone is fixed in Voice settings.
  const openSettings = error.code === "microphone-missing";
  const action = openSettings
    ? { label: m(msg("Open voice settings")), text: m(msg("Settings")) }
    : error.code === "transcription-failed"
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
              onPress: options.onDismiss,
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
      (openSettings
        ? LinkButton(h, {
            variant: "outline",
            size: compact ? "xs-pill" : "sm-pill",
            href: AppRoute.print(AppRoute.SettingsSection({ params: { section: "voice" } })),
            external: false,
          }).on("click", () => options.onDismiss)
        : Button(h, {
            variant: "outline",
            size: compact ? "xs-pill" : "sm-pill",
            disabled: options.disabled,
            onPress: options.onRetry,
          })
      )
        .attr("aria-label", action.label)
        .class("ms-auto shrink-0")
        .on("pointerdown", () => undefined, { preventDefault: "always" })
        .children(action.text),
    );
};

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
                    .class("h-1 overflow-hidden rounded-full bg-muted forced-colors:border")
                    .children(
                      h.div
                        .class(
                          "h-full bg-primary transition-[width] duration-200 forced-colors:bg-[Highlight]",
                        )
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
