import { Router } from "@effect/ui";
import type { DesktopPreviewAnnotationVoiceEvent } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { messagesFor } from "../../../i18n/messages.ts";
import { formatShortcutLabel, shortcutForCommand } from "../../../lib/keybindings.ts";
import { AppRoute } from "../../../routes.ts";
import * as ComposerApi from "../../../services/ComposerApi.ts";
import * as SettingsCoreApi from "../../../services/SettingsCoreApi.ts";
import { replaceRange } from "../../composer/composerLogic.ts";
import { microphoneOrder } from "../../composer/microphones.ts";
import type { AnnotationVoice } from "../preview/DesktopPreviewHost.ts";
import { dictationAvailable, finishDictation } from "./dictation.ts";

type Phase = "idle" | "recording" | "transcribing" | "error";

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
      ...(Option.isSome(keybindings) ? { keybindings: keybindings.value } : {}),
      context: { previewFocus: true, previewOpen: true, editableFocus: true },
    });
    const sessionId = SecureRandom.uuidV4Unsafe();

    const run: AnnotationVoice["run"] = ({ events, publish }) => {
      const session = {
        phase: "idle" as Phase,
        error: null as string | null,
        draft: { text: "", cursor: 0, selectionEnd: 0 },
      };
      return Effect.gen(function* () {
        const available = yield* dictationAvailable(api, core);
        const busy = () => session.phase === "recording" || session.phase === "transcribing";
        const status = () => {
          switch (session.phase) {
            case "idle":
              return null;
            case "recording":
              return m(msg("Recording", { $context: "voice input status" }));
            case "transcribing":
              return m(msg("Transcribing…"));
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
            preview: null,
            level: 0,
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

        const start = Effect.gen(function* () {
          if (!available || busy()) return;
          session.phase = "recording";
          session.error = null;
          yield* send(null);
          const settings = yield* Stream.runHead(core.clientSettings);
          const microphones = Option.match(settings, {
            onNone: () => [],
            onSome: (value) => microphoneOrder(value),
          });
          yield* api.voice.start(microphones).pipe(Effect.catch((error) => fail(error.message)));
        });

        const stop = Effect.gen(function* () {
          if (session.phase !== "recording") return;
          session.phase = "transcribing";
          yield* send(null);
          const text = yield* finishDictation(api, core);
          session.phase = "idle";
          if (text.length === 0) return yield* send(null);
          const { text: current, cursor, selectionEnd } = session.draft;
          const before = current.slice(0, cursor);
          const spacer = before.length > 0 && !/\s$/.test(before) ? " " : "";
          const next = replaceRange(current, cursor, selectionEnd, `${spacer}${text}`);
          session.draft = { text: next.text, cursor: next.cursor, selectionEnd: next.cursor };
          yield* send(next);
        }).pipe(Effect.catch((error) => fail(error.message)));

        const cancel = Effect.suspend(() => {
          session.phase = "idle";
          session.error = null;
          return api.voice.cancel.pipe(Effect.andThen(send(null)));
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
              return start;
            case "stop":
              return stop;
            case "cancel":
              return cancel;
            case "settings":
              return cancel.pipe(
                Effect.andThen(
                  router.push(AppRoute.SettingsSection({ params: { section: "voice" } })),
                ),
                Effect.asVoid,
              );
            case "key":
              // The composer's dictation chord toggles recording; held keys repeat keydown.
              if (event.keyboard?.type !== "keydown" || event.keyboard.repeat) return Effect.void;
              return session.phase === "recording" ? stop : start;
            case "skip":
            case "blur":
              return Effect.void;
          }
        };

        yield* send(null);
        yield* events.pipe(Stream.runForEach(handle));
      }).pipe(
        // The pick ended mid-recording: nothing it heard goes anywhere.
        Effect.ensuring(
          Effect.suspend(() => (session.phase === "recording" ? api.voice.cancel : Effect.void)),
        ),
      );
    };

    return {
      config: { sessionId, shortcuts: shortcut ? [shortcut] : [] },
      run,
    } satisfies AnnotationVoice;
  });
});
