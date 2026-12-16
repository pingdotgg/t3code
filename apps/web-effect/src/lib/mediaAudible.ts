// apps/web documentActivity's setMediaAudible: `data-audible` on the root while a player or a
// browser tab makes sound, which the chat minimap's wave follows. Electron has no `:playing`
// selector, so players report themselves.
const sources = new Set<string | HTMLAudioElement>();

const reflect = () => {
  for (const source of sources) {
    if (typeof source !== "string" && !source.isConnected) sources.delete(source);
  }
  document.documentElement.toggleAttribute("data-audible", sources.size > 0);
};

export function setMediaAudible(source: string | HTMLAudioElement, audible: boolean) {
  if (typeof document === "undefined") return;
  if (audible) sources.add(source);
  else sources.delete(source);
  reflect();
}

const audibleNow = (audio: HTMLAudioElement) =>
  !audio.paused &&
  !audio.ended &&
  !audio.error &&
  !audio.muted &&
  audio.volume > 0 &&
  audio.readyState >= audio.HAVE_FUTURE_DATA;

const PLAYBACK_EVENTS = [
  "playing",
  "volumechange",
  "waiting",
  "stalled",
  "emptied",
  "pause",
  "ended",
  "error",
] as const;

const onPlayback = (event: Event) => {
  if (event.target instanceof HTMLAudioElement)
    setMediaAudible(event.target, audibleNow(event.target));
};

let watchers = 0;

/**
 * Reports every `<audio>` in this document while something follows `data-audible`. Media events
 * don't bubble, so they are caught on the way down; a player removed while playing pauses
 * outside the document, so it is dropped when it is found detached.
 */
export function watchAudioPlayback(): () => void {
  if (typeof document === "undefined") return () => undefined;
  if (watchers++ === 0) {
    for (const type of PLAYBACK_EVENTS) document.addEventListener(type, onPlayback, true);
    for (const audio of document.querySelectorAll("audio")) {
      if (audibleNow(audio)) sources.add(audio);
    }
    reflect();
  }
  return () => {
    if (--watchers > 0) return;
    for (const type of PLAYBACK_EVENTS) document.removeEventListener(type, onPlayback, true);
    for (const source of sources) if (typeof source !== "string") sources.delete(source);
    reflect();
  };
}
