import { msg } from "gt-i18n";
import { useEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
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
  const openVoiceSettings = openSettings && voice.state.errorCode === "destination-disconnected";
  const label = voice.label ?? m(msg({ context: "noun, the draft being dictated into" })`Draft`);
  const statusLabel =
    voice.rawAudio && phase === "transcribing"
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
    showVoicePill({
      phase,
      label,
      statusLabel,
      elapsedText,
      retryable,
      onCancel: () => session.cancel(),
      onStop: () => session.stop(),
      onRetry: () => {
        if (openSettings) {
          session.cancel();
          if (openVoiceSettings) openAppLink({ kind: "settings", screen: { name: "Voice" } });
          else t3Platform().openAppSettings();
          return;
        }
        void session.retry();
      },
    });
  }, [
    visible,
    phase,
    label,
    statusLabel,
    elapsedText,
    retryable,
    openSettings,
    openVoiceSettings,
    session,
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
