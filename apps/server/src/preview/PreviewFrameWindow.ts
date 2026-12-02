const MAX_FRAMES_IN_FLIGHT = 6;
const QUEUE_DELAY_MS = 50;
const BASELINE_BUCKET_MS = 5_000;
const STALE_AFTER_MS = 2_000;
const GROWTH_HOLD_MS = 5_000;
const FASTER_LINK_RATIO = 0.75;

// How many unacked frames a viewer's link may carry. One caps the stream at a frame per round
// trip; more delay replies on a slow link. A frame behind another that returns on time shows
// the link carries both. One that returns late right after the limit rose shows it does not,
// and that limit is not tried again until round trips show a faster link.
export const makePreviewFrameWindow = () => {
  let limit = 1;
  let lastAckAt = Number.NEGATIVE_INFINITY;
  let reducedAt = Number.NEGATIVE_INFINITY;
  let ceiling = MAX_FRAMES_IN_FLIGHT;
  let ceilingRoundTrip = 0;
  // The limit rose and no frame that filled it has returned yet.
  let unproven = false;
  let bucketAt = Number.NEGATIVE_INFINITY;
  let fastest = Number.POSITIVE_INFINITY;
  let fastestBefore = Number.POSITIVE_INFINITY;
  // `filled` is the limit a frame filled when it was sent, or 0 when it left room.
  const inFlight: Array<{ readonly sentAt: number; readonly filled: number }> = [];

  const forgetStale = (now: number) => {
    if (now - lastAckAt <= STALE_AFTER_MS) return false;
    limit = 1;
    unproven = false;
    fastest = fastestBefore = Number.POSITIVE_INFINITY;
    return true;
  };

  return {
    canSend: (now: number) => {
      forgetStale(now);
      return inFlight.length < limit;
    },
    sent: (now: number) => {
      inFlight.push({ sentAt: now, filled: inFlight.length + 1 >= limit ? limit : 0 });
    },
    acked: (now: number) => {
      const frame = inFlight.shift();
      if (frame === undefined) return;
      const first = forgetStale(now);
      lastAckAt = now;
      const roundTrip = now - frame.sentAt;
      if (now - bucketAt > BASELINE_BUCKET_MS) {
        bucketAt = now;
        fastestBefore = fastest;
        fastest = roundTrip;
      } else {
        fastest = Math.min(fastest, roundTrip);
      }
      const baseline = Math.min(fastest, fastestBefore);
      if (roundTrip - baseline > QUEUE_DELAY_MS) {
        // Frames sent before the last reduction report the queue it already answered.
        if (frame.sentAt < reducedAt) return;
        if (unproven) {
          limit -= 1;
          ceiling = limit;
          ceilingRoundTrip = baseline;
        } else {
          // This limit has carried frames on time, so the queue may pass: try it again later.
          limit = Math.max(1, limit >> 1);
        }
        reducedAt = now;
        unproven = false;
        return;
      }
      if (roundTrip < ceilingRoundTrip * FASTER_LINK_RATIO) {
        ceiling = MAX_FRAMES_IN_FLIGHT;
        ceilingRoundTrip = 0;
      }
      if (frame.filled !== limit) return;
      unproven = false;
      if (!first && limit < ceiling && now - reducedAt >= GROWTH_HOLD_MS) {
        limit += 1;
        unproven = true;
      }
    },
  };
};
