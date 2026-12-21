import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import { contextChipAccent } from "../../lib/composerChipPresentation";
import { markdownIconAssetUri } from "../../lib/markdownFileIcons";
import type { MobileThemeVariables } from "../../lib/mobileTheme";
import { collectVoiceMarkers, VOICE_MARKER_ICON, type VoiceMarkerRange } from "./voiceMarkers";

const MIC_ICON = require("../../../assets/icons/voice-marker-mic.png");
const VOICE_CHIP_ACCENT = "#d0546e";
const FAILED_VOICE_CHIP_ACCENT = "#7f8793";

export type VoiceMarkerToken = VoiceMarkerRange & {
  readonly type: "voice";
  readonly value: string;
};

/** The editor's chips plus one per dictation marker; nothing else chips inside a marker. */
export function withVoiceMarkerTokens<T extends { readonly start: number; readonly end: number }>(
  text: string,
  tokens: ReadonlyArray<T>,
): ReadonlyArray<T | VoiceMarkerToken> {
  const markers = collectVoiceMarkers(text);
  if (markers.length === 0) return tokens;
  return [
    ...tokens.filter(
      (token) => !markers.some((marker) => token.start < marker.end && token.end > marker.start),
    ),
    ...markers.map((marker) => ({ ...marker, type: "voice" as const, value: marker.label })),
  ].sort((a, b) => a.start - b.start);
}

/** The words heard so far, or that the words are on their way. */
export function voiceMarkerChipLabel(label: string, resolve: MessageResolver = m): string {
  const words = (
    label.startsWith(VOICE_MARKER_ICON) ? label.slice(VOICE_MARKER_ICON.length) : label
  ).trim();
  return (
    words ||
    resolve(
      msg({
        context: "composer chip that marks where dictated words land once they are transcribed",
      })`Transcribing…`,
    )
  );
}

/** A marker as the native composer draws it; it is not tappable, so it keeps its own type. */
export function voiceMarkerChip(
  token: VoiceMarkerToken,
  theme: MobileThemeVariables,
  textColor: string,
  resolve: MessageResolver,
  failedVoiceMarkers: string,
) {
  const failed = failedVoiceMarkers.split("\n").includes(token.id);
  return {
    type: token.type,
    source: token.source,
    start: token.start,
    end: token.end,
    accent: contextChipAccent(
      failed ? FAILED_VOICE_CHIP_ACCENT : VOICE_CHIP_ACCENT,
      theme,
      textColor,
    ),
    label: failed
      ? resolve(
          msg({
            context: "composer chip of a dictation whose words could not be transcribed yet",
          })`Not transcribed`,
        )
      : voiceMarkerChipLabel(token.label, resolve),
    detail: "",
    iconUri: markdownIconAssetUri(MIC_ICON) ?? null,
    tintsIcon: true,
  };
}
