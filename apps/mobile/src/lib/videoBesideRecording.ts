interface SessionToken {
  readonly kind: "playback" | "recording";
  readonly nativePlayback?: boolean;
  readonly onCancel?: () => void;
  released: boolean;
}

// The one video that plays while a recording owns the session.
let companion: SessionToken | null = null;

// On Android expo-video holds its own audio focus and expo-audio records without any, so a
// video can keep playing during a dictation. iOS shares one AVAudioSession, which ending the
// recording deactivates, so there the recording stays exclusive.
function playsBesideRecording(token: SessionToken): boolean {
  return (
    process.env.EXPO_OS === "android" && token.kind === "playback" && token.nativePlayback === true
  );
}

function cancelCompanion(): void {
  const previous = companion;
  companion = null;
  if (previous && !previous.released) previous.onCancel?.();
}

/** A video started during a recording plays beside it; one video at a time. */
export function joinRecording(token: SessionToken): void {
  if (!playsBesideRecording(token)) return;
  cancelCompanion();
  companion = token;
}

/** Whether the old owner keeps playing under the new one instead of being cancelled. */
export function keepsPlayingUnder(previous: SessionToken | null, next: SessionToken): boolean {
  if (
    next.kind === "recording" &&
    previous &&
    !previous.released &&
    playsBesideRecording(previous)
  ) {
    if (companion !== previous) cancelCompanion();
    companion = previous;
    return true;
  }
  if (next.kind === "playback") cancelCompanion();
  return false;
}

export function isBesideRecording(token: SessionToken): boolean {
  return companion === token;
}

export function leaveRecording(token: SessionToken): void {
  if (companion === token) companion = null;
}

/** When the recording ends, the video playing beside it owns the session again. */
export function takeCompanion(): SessionToken | null {
  const next = companion;
  companion = null;
  return next && !next.released ? next : null;
}
