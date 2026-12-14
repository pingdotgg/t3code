/**
 * Which dictation a screen recording controls. The composer's dictation handle follows the draft,
 * not one session, so the recorder keeps its own record: it owns the dictation it started from that
 * start until the dictation next goes idle. A dictation started after that belongs to the user.
 */
export interface RecordingDictation {
  /** The start call returned. */
  settled: boolean;
  /** Dictation was seen running after this recording started it. */
  sawActive: boolean;
  /** It went idle again, so nothing running now belongs to the recording. */
  ended: boolean;
}

export function createRecordingDictation(): RecordingDictation {
  return { settled: false, sawActive: false, ended: false };
}

export function observeDictationIdle(dictation: RecordingDictation, idle: boolean): void {
  if (dictation.ended) return;
  if (!idle) dictation.sawActive = true;
  else if (dictation.sawActive) dictation.ended = true;
}

/** What Stop or Discard does with the dictation: cancel a start still preparing, end the owned session, or leave it. */
export function recordingDictationAction(
  dictation: RecordingDictation,
): "cancel-start" | "end-session" | "none" {
  if (dictation.ended) return "none";
  if (!dictation.settled) return "cancel-start";
  return dictation.sawActive ? "end-session" : "none";
}
