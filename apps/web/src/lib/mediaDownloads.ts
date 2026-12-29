// Chromium opens at most six HTTP/1.1 connections to a server, and a player that has played keeps
// one for about 15 seconds after it pauses. Four leaves room for the rest of the app.
const MAX_OPEN_DOWNLOADS = 4;

// Least recently played first.
const playedMedia = new Set<HTMLMediaElement>();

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
  media.autoplay = false;
  media.load();
  media.currentTime = currentTime;
  media.playbackRate = playbackRate;
}

/** Call on `play`, so players paused earlier cannot hold every connection this one needs. */
export function limitOpenMediaDownloads(playing: HTMLMediaElement) {
  if (playing.currentSrc.startsWith("blob:")) return;
  if (!playedMedia.delete(playing)) {
    // Reloading or unmounting a player empties it, which closes its download.
    playing.addEventListener("emptied", () => playedMedia.delete(playing), { once: true });
  }
  playedMedia.add(playing);
  const open = [...playedMedia].filter((media) => media === playing || !isDownloaded(media));
  const paused = open.filter((media) => media !== playing && media.paused);
  for (const media of paused.slice(0, Math.max(0, open.length - MAX_OPEN_DOWNLOADS))) {
    playedMedia.delete(media);
    reloadPaused(media);
  }
}
