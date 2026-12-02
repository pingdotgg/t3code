const MAX_FRAMES_IN_FLIGHT = 6;
const STALE_AFTER_MS = 2_000;
const LATENCY_BUCKET_MS = 5_000;

// Whether a viewer's link is done carrying the frames it was sent, so that the next one waits
// behind none of them and a reply behind at most one. An empty message sent ahead of a frame
// on an idle link returns in the link's latency; what a frame takes beyond that is its
// transfer time. Nothing is assumed of a link that has not just been measured.
export const makePreviewFrameWindow = () => {
  let lastAckAt = Number.NEGATIVE_INFINITY;
  let bucketAt = Number.NEGATIVE_INFINITY;
  let latency = Number.POSITIVE_INFINITY;
  let latencyBefore = Number.POSITIVE_INFINITY;
  let msPerByte: number | null = null;
  let freeAt = Number.NEGATIVE_INFINITY;
  // A latency probe has no bytes.
  const inFlight: Array<{ readonly sentAt: number; readonly bytes: number }> = [];

  const forgetStale = (now: number) => {
    if (now - lastAckAt <= STALE_AFTER_MS) return;
    latency = latencyBefore = Number.POSITIVE_INFINITY;
    msPerByte = null;
  };

  return {
    /** An idle link can be measured: send an empty message and report it before the frame. */
    idle: () => inFlight.length === 0,
    canSend: (now: number) => {
      forgetStale(now);
      if (inFlight.length === 0) return true;
      if (msPerByte === null) return false;
      let frames = 0;
      let busyUntil = freeAt;
      for (const sent of inFlight) {
        if (sent.bytes > 0) frames += 1;
        busyUntil = Math.max(busyUntil, sent.sentAt) + sent.bytes * msPerByte;
      }
      return frames < MAX_FRAMES_IN_FLIGHT && now >= busyUntil;
    },
    sent: (now: number, bytes: number) => {
      inFlight.push({ sentAt: now, bytes });
    },
    acked: (now: number) => {
      const acked = inFlight.shift();
      if (acked === undefined) return;
      forgetStale(now);
      lastAckAt = now;
      const roundTrip = now - acked.sentAt;
      if (acked.bytes === 0) {
        // The shortest recent probe: a delayed one must not pass for the link's latency.
        if (now - bucketAt > LATENCY_BUCKET_MS) {
          bucketAt = now;
          latencyBefore = latency;
          latency = roundTrip;
        } else {
          latency = Math.min(latency, roundTrip);
        }
        return;
      }
      const known = Math.min(latency, latencyBefore);
      if (!Number.isFinite(known)) return;
      freeAt = now - known;
      // No ack returns sooner than the link allows, so the latest one is never too low a
      // measure, and a late one slows only the frame after it.
      msPerByte = Math.max(0, roundTrip - known) / acked.bytes;
    },
  };
};
