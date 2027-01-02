import { msg } from "gt-i18n";
import { useEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { hideVoicePill, showVoicePill } from "../../ui/uikit.ts";
import { formatVoiceElapsed, resolveVoiceComposerPresentation } from "./voiceInputPresentation.ts";
import { useGlobalVoiceInput } from "./voiceSession.ts";

export function GlobalVoiceInputControl() {
  const voice = useGlobalVoiceInput();
  const m = useMessages();
  const shownRef = useRef(false);
  const presentation = resolveVoiceComposerPresentation(voice.state, m);
  const { phase, waitingForExport, canRetryExport } = voice.state;
  const visible =
    waitingForExport ||
    (presentation.statusLabel !== null &&
      !(voice.ownerKey !== null && voice.focusedOwners.has(voice.ownerKey)));

  const openSettings = phase === "error" && voice.state.errorAction === "settings";
  const label = voice.label ?? m(msg({ context: "noun, the draft being dictated into" })`Draft`);
  const statusLabel = waitingForExport
    ? m(msg("Finishing previous audio export…"))
    : voice.rawAudio && phase === "transcribing"
      ? m(msg("Saving…"))
      : (presentation.statusLabel ?? "");
  const elapsedText = formatVoiceElapsed(voice.elapsedSeconds);
  const retryable =
    phase === "error" && voice.state.errorCode !== "no-speech" && (openSettings || voice.canRetry);

  // The hook returns a new object on every level update; the session behind it never changes.
  const { session } = voice;

  useEffect(() => {
    if (!visible) {
      if (shownRef.current) {
        shownRef.current = false;
        hideVoicePill();
      }
      return;
    }
    shownRef.current = true;
    const show = () =>
      showVoicePill({
        phase: waitingForExport ? "waitingForExport" : phase,
        label,
        statusLabel,
        elapsedText,
        retryable,
        onCancel: () => {
          if (!waitingForExport || session.getSnapshot().state.waitingForExport) session.cancel();
        },
        onStop: () => session.stop(),
        onRetry: () => {
          if (openSettings) {
            session.cancel();
            t3Platform().openAppSettings();
            return;
          }
          void session.retry();
        },
      });
    show();
    if (canRetryExport || waitingForExport) {
      return onAppStateChange((state) => {
        if (state !== "active") return;
        const current = session.getSnapshot().state;
        if (waitingForExport ? current.waitingForExport : current.canRetryExport) show();
      });
    }
  }, [
    visible,
    phase,
    label,
    statusLabel,
    elapsedText,
    retryable,
    openSettings,
    session,
    canRetryExport,
    waitingForExport,
  ]);

  useEffect(
    () => () => {
      if (shownRef.current) {
        shownRef.current = false;
        hideVoicePill();
      }
    },
    [],
  );
  return null;
}
