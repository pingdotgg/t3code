import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { t3Platform } from "../../platform/native.ts";
import { hideVoicePill, showVoicePill } from "../../ui/uikit.ts";
import { formatVoiceElapsed, resolveVoiceComposerPresentation } from "./voiceInputPresentation.ts";
import { useGlobalVoiceInput } from "./voiceSession.ts";

/**
 * Mirrors apps/mobile's GlobalVoiceInputControl: renders a floating edge-docked dictation pill
 * above all tabs, pushed screens, and sheets whenever dictation is active or errored away from
 * the composer that started it. Does zero native work while idle or while that composer is focused.
 */
export function GlobalVoiceInputControl() {
  const voice = useGlobalVoiceInput();
  const m = useMessages();
  const shownRef = useRef(false);
  const presentation = resolveVoiceComposerPresentation(voice.state, m);
  const visible =
    presentation.statusLabel !== null &&
    !(voice.ownerKey !== null && voice.focusedOwners.has(voice.ownerKey));

  const phase = voice.state.phase;
  const openSettings = phase === "error" && voice.state.errorAction === "settings";
  const label = voice.label ?? m(msg({ context: "noun, the draft being dictated into" })`Draft`);
  const statusLabel =
    voice.rawAudio && phase === "transcribing"
      ? m(msg("Saving…"))
      : (presentation.statusLabel ?? "");
  const elapsedText = formatVoiceElapsed(voice.elapsedSeconds);
  const retryable =
    phase === "error" && voice.state.errorCode !== "no-speech" && (openSettings || voice.canRetry);

  const onCancel = useEffectEvent(() => voice.cancel());
  const onStop = useEffectEvent(() => voice.stop());
  const onRetry = useEffectEvent(() => {
    if (openSettings) {
      voice.cancel();
      t3Platform().openAppSettings();
      return;
    }
    voice.retry();
  });

  useEffect(() => {
    if (!visible) {
      if (shownRef.current) {
        shownRef.current = false;
        hideVoicePill();
      }
      return;
    }
    shownRef.current = true;
    showVoicePill({
      phase,
      label,
      statusLabel,
      elapsedText,
      retryable,
      onCancel,
      onStop,
      onRetry,
    });
  }, [visible, phase, label, statusLabel, elapsedText, retryable]);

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
