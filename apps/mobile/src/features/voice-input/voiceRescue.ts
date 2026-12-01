import * as Clipboard from "expo-clipboard";
import * as Sharing from "expo-sharing";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import type { VoiceOutboxItem } from "./voiceOutbox";
import { voiceOutboxAudioFile } from "./voiceOutboxStore";
import { voiceItemWords } from "./voiceThreadMessages";

/** The recording itself, for when no words exist yet: it can be sent or transcribed elsewhere. */
export const hasVoiceAudio = (item: VoiceOutboxItem) =>
  item.sourceUri === null && voiceOutboxAudioFile(item.id).exists;

export function copyVoiceWords(item: VoiceOutboxItem): void {
  const words = voiceItemWords(item);
  if (!words) return;
  Clipboard.setStringAsync(words).catch(() =>
    Dialog.alert(m(msg("Could not copy the words")), m(msg("Try again."))),
  );
}

export function shareVoiceAudio(item: VoiceOutboxItem): void {
  void Sharing.shareAsync(voiceOutboxAudioFile(item.id).uri, {
    mimeType: "audio/aac",
    dialogTitle: m(msg("Voice message")),
  }).catch((error: unknown) =>
    Dialog.alert(
      m(msg("Could not share the recording")),
      error instanceof Error ? error.message : String(error),
    ),
  );
}
