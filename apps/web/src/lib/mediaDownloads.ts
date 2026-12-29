// Chromium opens at most six HTTP/1.1 connections to an origin, and a player keeps one for 15 to 20
// seconds after it pauses. Five paused ones leave one for the starting player.
const MAX_PAUSED_DOWNLOADS = 5;
const PAUSED_DOWNLOAD_MS = 20_000;

// When each player paused, oldest first. Older pauses hold no connection, so they are dropped.
const recentlyPaused = new Map<HTMLMediaElement, number>();

function dropClosedDownloads() {
  for (const [media, pausedAt] of recentlyPaused) {
    if (performance.now() - pausedAt < PAUSED_DOWNLOAD_MS) return;
    recentlyPaused.delete(media);
  }
}

// Reloading or unmounting a player closes its download.
function onEmptied(event: Event) {
  recentlyPaused.delete(event.currentTarget as HTMLMediaElement);
}

function onPause(event: Event) {
  const media = event.currentTarget as HTMLMediaElement;
  dropClosedDownloads();
  recentlyPaused.set(media, performance.now());
  media.addEventListener("emptied", onEmptied, { once: true });
}

function isDownloaded(media: HTMLMediaElement) {
  const { buffered, currentTime, duration } = media;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && buffered.end(i) >= duration) return true;
  }
  return false;
}

/** Only a reload closes a paused download. The player keeps its position and speed. */
function reloadPaused(media: HTMLMediaElement) {
  const { currentTime, playbackRate } = media;
  const restore = () => {
    if (media.currentTime !== currentTime) media.currentTime = currentTime;
    media.playbackRate = playbackRate;
  };
  media.autoplay = false;
  media.load();
  restore();
  // An expired URL fails this load, and the renewed one starts at 0 again.
  media.addEventListener("loadedmetadata", restore, { once: true });
}

/** Call on `play`, so players paused just before cannot hold every connection this one needs. */
export function limitOpenMediaDownloads(playing: HTMLMediaElement) {
  // T3 Code serves plain HTTP. HTTPS servers mostly speak HTTP/2, which has no such limit.
  if (!playing.currentSrc.startsWith("http:")) return;
  playing.addEventListener("pause", onPause, { once: true });
  recentlyPaused.delete(playing);
  dropClosedDownloads();
  if (recentlyPaused.size <= MAX_PAUSED_DOWNLOADS) return;
  const { origin } = new URL(playing.currentSrc);
  const open = [...recentlyPaused.keys()].filter(
    (media) => new URL(media.currentSrc).origin === origin && !isDownloaded(media),
  );
  for (const media of open.slice(0, -MAX_PAUSED_DOWNLOADS)) {
    recentlyPaused.delete(media);
    reloadPaused(media);
  }
}
