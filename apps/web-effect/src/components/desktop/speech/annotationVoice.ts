import * as Router from "effect/ui/Router";
import type { DesktopPreviewAnnotationVoiceEvent } from "@t3tools/contracts/ipc";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { messagesFor } from "../../../i18n/messages.ts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  formatShortcutLabel,
  shortcutForCommand,
} from "../../../lib/keybindings.ts";
import { AppRoute } from "../../../routes.ts";
import * as ComposerApi from "../../../services/ComposerApi.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { replaceRange } from "../../../domain/composer/composerLogic.ts";
import type { AnnotationVoice } from "../../../services/desktop/DesktopPreviewHost.ts";
import {
  cleansUp,
  cleanUpTranscript,
  dictationAvailable,
  finishDictation,
  interruptedVoiceError,
  startDictation,
} from "./dictation.ts";

type Phase = "idle" | "preparing" | "recording" | "transcribing" | "post-processing" | "error";

const HOLD_THRESHOLD_MS = 300;

/**
 * apps/web's PreviewAnnotationSpeech: dictation in the annotation editor the preview page draws,
 * through the composer's own recorder and transcriber. Nothing records until the user asks.
 */
export const makeAnnotationVoice = Effect.gen(function* () {
  const api = yield* ComposerApi.ComposerApi;
  const core = yield* SettingsCoreApi.SettingsCoreApi;
  const router = yield* Router.Router;

  return Effect.fn("annotationVoice.session")(function* (locale: string) {
    const m = messagesFor(locale);
    // The page learns only the dictation chord, never the whole keybinding config.
    const keybindings = yield* Stream.runHead(core.serverState).pipe(
      Effect.map(Option.map((state) => state.keybindings)),
      Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeedNone }),
      Effect.orElseSucceed(() => Option.none()),
    );
    const shortcut = shortcutForCommand("composer.dictation", {
      keybindings: Option.getOrElse(keybindings, () => DEFAULT_RESOLVED_KEYBINDINGS),
      context: { previewFocus: true, previewOpen: true, editableFocus: true },
    });
    const sessionId = SecureRandom.uuidV4Unsafe();

    const run: AnnotationVoice["run"] = ({ events, publish }) => {
      const session = {
        phase: "idle" as Phase,
        error: null as string | null,
        draft: { text: "", cursor: 0, selectionEnd: 0 },
        level: 0,
        preview: null as string | null,
        /** The chord held down, for hold-to-talk: its key and when it went down. */
        press: null as { readonly code: string; readonly at: number } | null,
        stopQueued: false,
        skip: null as Deferred.Deferred<void> | null,
        finishing: null as Fiber.Fiber<void> | null,
      };
      return Effect.gen(function* () {
        // apps/web's PreviewAnnotationSpeech: `offerSetup: false`, the annotation wouldn't survive Settings.
        const available = yield* dictationAvailable(core, { offerSetup: false });
        const busy = () => session.phase !== "idle" && session.phase !== "error";
        const status = () => {
          switch (session.phase) {
            case "idle":
              return null;
            case "preparing":
              return m(msg("Starting…"));
            case "recording":
              return m(msg({ context: "voice input status" })`Recording`);
            case "transcribing":
              return m(msg("Transcribing…"));
            case "post-processing":
              return m(msg("Cleaning up…"));
            case "error":
              return m(session.error ?? msg("Voice input failed"));
          }
        };
        const send = (draft: { text: string; cursor: number } | null) =>
          publish({
            sessionId,
            available,
            phase: session.phase,
            errorAction: session.phase === "error" ? "retry" : null,
            status: status(),
            preview:
              session.phase === "recording" || session.phase === "transcribing"
                ? session.preview
                : null,
            level: session.phase === "recording" ? session.level : 0,
            shortcutLabel: shortcut ? formatShortcutLabel(shortcut) : null,
            freezesEditor: busy(),
            blocksSubmission: busy(),
            draft,
          }).pipe(Effect.ignore);
        const fail = (message: string) =>
          Effect.suspend(() => {
            session.phase = "error";
            session.error = message;
            return send(null);
          });

        // The level and live transcript reach the page as the recording runs.
        yield* api.voice.activity.pipe(
          Stream.runForEach((activity) => {
            const preview = activity.preview
              ? activity.preview.committed + activity.preview.tentative
              : null;
            if (activity.level === session.level && preview === session.preview) return Effect.void;
            session.level = activity.level;
            session.preview = preview;
            return session.phase === "recording" || session.phase === "transcribing"
              ? send(null)
              : Effect.void;
          }),
          Effect.forkChild,
        );

        // apps/web's interruptRecording: a microphone that fails partway drops the take.
        yield* api.voice.interruptions.pipe(
          Stream.runForEach((code) =>
            session.phase === "recording"
              ? api.voice.cancel.pipe(Effect.andThen(fail(interruptedVoiceError(code).message)))
              : Effect.void,
          ),
          Effect.forkChild,
        );

        const insert = (text: string) =>
          Effect.suspend(() => {
            session.phase = "idle";
            if (text.length === 0) return send(null);
            const { text: current, cursor, selectionEnd } = session.draft;
            const before = current.slice(0, cursor);
            const spacer = before.length > 0 && !/\s$/.test(before) ? " " : "";
            const next = replaceRange(current, cursor, selectionEnd, `${spacer}${text}`);
            session.draft = { text: next.text, cursor: next.cursor, selectionEnd: next.cursor };
            return send(next);
          });

        const finish = Effect.gen(function* () {
          const text = yield* finishDictation(api, core);
          if (!(yield* cleansUp(core, text))) return yield* insert(text);
          session.phase = "post-processing";
          const skip = yield* Deferred.make<void>();
          session.skip = skip;
          yield* send(null);
          const { text: draft, cursor, selectionEnd } = session.draft;
          const cleaned = yield* cleanUpTranscript(api, core, text, {
            text: draft,
            selection: { start: cursor, end: selectionEnd },
          }).pipe(
            Effect.orElseSucceed(() => text),
            Effect.raceFirst(Deferred.await(skip).pipe(Effect.as(text))),
          );
          session.skip = null;
          yield* insert(cleaned);
        }).pipe(Effect.catch((error) => fail(error.message)));

        const stop = Effect.gen(function* () {
          if (session.phase === "preparing") {
            session.stopQueued = true;
            return;
          }
          if (session.phase !== "recording") return;
          session.phase = "transcribing";
          session.press = null;
          yield* send(null);
          session.finishing = yield* Effect.forkChild(finish);
        });

        const start = Effect.gen(function* () {
          if (!available || busy()) return;
          session.phase = "preparing";
          session.error = null;
          session.stopQueued = false;
          yield* send(null);
          const started = yield* startDictation(api, core);
          if (session.phase !== "preparing") return yield* api.voice.cancel;
          switch (started._tag) {
            case "NeedsModel":
              return yield* fail(msg("Could not start voice input"));
            case "NeedsDestination":
            case "Off":
              return yield* cancel;
            case "Unavailable":
              return yield* fail(started.reason);
            case "Recording":
              session.phase = "recording";
              yield* send(null);
              if (session.stopQueued) yield* stop;
          }
        }).pipe(Effect.catch((error) => fail(error.message)));

        const cancel = Effect.gen(function* () {
          const finishing = session.finishing;
          session.finishing = null;
          if (finishing) yield* Fiber.interrupt(finishing);
          session.phase = "idle";
          session.error = null;
          session.press = null;
          yield* api.voice.cancel;
          yield* send(null);
        });

        // apps/web's useDictationShortcut: the chord toggles, and hold mode (or auto held past
        // 300 ms) finishes when it is released.
        const release = Effect.fn("annotationVoice.release")(function* (press: {
          readonly code: string;
          readonly at: number;
        }) {
          const settings = yield* Stream.runHead(core.clientSettings);
          const mode = Option.match(settings, {
            onNone: () => "auto" as const,
            onSome: (value) => value.voiceShortcutMode,
          });
          const held = performance.now() - press.at >= HOLD_THRESHOLD_MS;
          if (mode === "hold" || (mode === "auto" && held)) yield* stop;
        });
        const key = Effect.fn("annotationVoice.key")(function* (
          keyboard: NonNullable<DesktopPreviewAnnotationVoiceEvent["keyboard"]>,
        ) {
          const code = keyboard.code || keyboard.key;
          if (keyboard.type === "keydown") {
            if (keyboard.key === "Escape") return busy() ? yield* cancel : undefined;
            if (keyboard.repeat) return;
            if (session.phase === "recording") return yield* stop;
            if (busy()) return;
            session.press = { code, at: performance.now() };
            return yield* start;
          }
          const press = session.press;
          if (press === null || code !== press.code) return;
          session.press = null;
          yield* release(press);
        });

        const handle = (event: DesktopPreviewAnnotationVoiceEvent) => {
          session.draft = {
            text: event.text,
            cursor: Math.min(event.cursor, event.text.length),
            selectionEnd: Math.min(event.selectionEnd ?? event.cursor, event.text.length),
          };
          switch (event.action) {
            case "focus":
            case "sync":
              return send(null);
            case "start":
              return Effect.forkChild(start).pipe(Effect.asVoid);
            case "stop":
              return stop;
            case "cancel":
              return cancel;
            case "skip":
              return session.skip ? Deferred.succeed(session.skip, undefined) : Effect.void;
            case "settings":
              return cancel.pipe(
                Effect.andThen(
                  router.push(AppRoute.SettingsSection({ params: { section: "voice" } })),
                ),
                Effect.asVoid,
              );
            case "key":
              return event.keyboard === undefined
                ? Effect.void
                : Effect.forkChild(key(event.keyboard)).pipe(Effect.asVoid);
            case "blur": {
              const press = session.press;
              session.press = null;
              return press === null ? Effect.void : release(press);
            }
          }
        };

        yield* send(null);
        yield* events.pipe(Stream.runForEach(handle));
      }).pipe(
        // The pick ended mid-recording: nothing it heard goes anywhere.
        Effect.ensuring(
          Effect.suspend(() =>
            session.phase === "idle" || session.phase === "error" ? Effect.void : api.voice.cancel,
          ),
        ),
      );
    };

    return {
      config: { sessionId, shortcuts: shortcut ? [shortcut] : [] },
      run,
    } satisfies AnnotationVoice;
  });
});
