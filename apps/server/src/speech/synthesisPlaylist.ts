import { SPEECH_SYNTHESIS_AUDIO_PATH } from "@t3tools/contracts";

// Short segments get the first audio out soon; past the first minute, longer ones keep the list
// short.
const SHORT_SEGMENTS = 60;
const LONG_SEGMENT_SECONDS = 4;

/** When segment `index` of a speech playlist starts, in seconds. */
export const speechSegmentStart = (index: number) =>
  Math.min(index, SHORT_SEGMENTS) + Math.max(0, index - SHORT_SEGMENTS) * LONG_SEGMENT_SECONDS;

/**
 * How many segments to list for `text`, whose length in seconds is unknown until it is spoken: a
 * second for each character, several times what the slowest speech takes.
 */
export const speechSegmentCount = (text: string) =>
  SHORT_SEGMENTS + Math.ceil(text.length / LONG_SEGMENT_SECONDS);

/**
 * An HLS playlist for speech still being made. AVPlayer refuses to play faster than real time
 * near the end of a live playlist, so this one is complete from the start: a segment that is not
 * made yet answers once it is, and those past the end of the speech are silent, then empty.
 */
export function speechPlaylist(token: string, segments: number) {
  const audio = SPEECH_SYNTHESIS_AUDIO_PATH.slice(SPEECH_SYNTHESIS_AUDIO_PATH.lastIndexOf("/") + 1);
  return [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-TARGETDURATION:${LONG_SEGMENT_SECONDS}`,
    ...Array.from({ length: segments }, (_, index) => {
      const seconds = speechSegmentStart(index + 1) - speechSegmentStart(index);
      return `#EXTINF:${seconds},\n${audio}?token=${encodeURIComponent(token)}&segment=${index}`;
    }),
    "#EXT-X-ENDLIST",
    "",
  ].join("\n");
}

// AVPlayer starts, and goes on after waiting for audio, only once it holds a few seconds. Silence
// after the speech gives it those; empty segments would have it ask for every one left first. A
// player that is not told when the speech ends still comes to the empty ones and finishes.
const SILENT_SECONDS = 16;

/**
 * Silence from where the speech ends to `until`, for the segment that starts at `from`: when its
 * first frame plays, and its frames. A `frame` with its `header` and no data decodes to silence.
 */
export function speechSilence(
  frame: { readonly header: Uint8Array; readonly length: number; readonly seconds: number },
  speechSeconds: number,
  from: number,
  until: number,
) {
  const first = Math.max(0, Math.ceil((from - speechSeconds) / frame.seconds));
  const end = Math.ceil(
    (Math.min(until, speechSeconds + SILENT_SECONDS) - speechSeconds) / frame.seconds,
  );
  const frames = new Uint8Array(Math.max(0, end - first) * frame.length);
  for (let at = 0; at < frames.length; at += frame.length) frames.set(frame.header, at);
  return { seconds: speechSeconds + first * frame.seconds, frames };
}

const TIMESTAMP_OWNER = "com.apple.streaming.transportStreamTimestamp\0";

/** The ID3 tag HLS requires at the start of an MP3 segment: when it plays, on a 90 kHz clock. */
export function speechSegmentTag(seconds: number) {
  const frameSize = TIMESTAMP_OWNER.length + 8;
  const tag = new Uint8Array(20 + frameSize);
  const view = new DataView(tag.buffer);
  const text = new TextEncoder();
  // Both sizes are below 128, where ID3's 7-bit bytes read as plain ones.
  tag.set([...text.encode("ID3"), 4, 0, 0, 0, 0, 0, 10 + frameSize]);
  tag.set([...text.encode("PRIV"), 0, 0, 0, frameSize, 0, 0], 10);
  tag.set(text.encode(TIMESTAMP_OWNER), 20);
  view.setBigUint64(20 + TIMESTAMP_OWNER.length, BigInt(Math.round(seconds * 90_000)));
  return tag;
}
