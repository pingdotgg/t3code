const MAX_FRAMES_IN_FLIGHT = 6;
const QUEUE_DELAY_MS = 50;
const BASELINE_BUCKET_MS = 5_000;
const STALE_AFTER_MS = 2_000;
const GROWTH_HOLD_MS = 5_000;
const MAX_GROWTH_HOLD_MS = 60_000;

// How many unacked frames a viewer's link may carry. One caps the stream at a frame per round
// trip; more delay replies on a slow link. So the limit rises only when a frame sent into a
// full window returns as fast as the quickest recent one, halves and holds when one returns
// late (it queued), and is one again when no recent ack says what the link carries.
export const makePreviewFrameWindow = () => {
  let limit = 1;
  let lastAckAt = Number.NEGATIVE_INFINITY;
  let reducedAt = Number.NEGATIVE_INFINITY;
  // Doubles each time a raised limit queued at once, so a slow link is tried ever less often.
  let hold = GROWTH_HOLD_MS;
  let grew = false;
  let bucketAt = Number.NEGATIVE_INFINITY;
  let fastest = Number.POSITIVE_INFINITY;
  let fastestBefore = Number.POSITIVE_INFINITY;
  // `filled` is the limit a frame filled when it was sent, or 0 when it left room.
  const inFlight: Array<{ readonly sentAt: number; readonly filled: number }> = [];

  const forgetStale = (now: number) => {
    if (now - lastAckAt <= STALE_AFTER_MS) return false;
    limit = 1;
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
      if (roundTrip - Math.min(fastest, fastestBefore) > QUEUE_DELAY_MS) {
        // Frames sent before the last reduction report the queue it already answered.
        if (frame.sentAt >= reducedAt) {
          limit = Math.max(1, limit >> 1);
          reducedAt = now;
          if (grew) hold = Math.min(MAX_GROWTH_HOLD_MS, hold * 2);
          grew = false;
        }
      } else if (!first && frame.filled === limit && now - reducedAt >= hold) {
        if (!grew) grew = true;
        else hold = GROWTH_HOLD_MS;
        limit = Math.min(MAX_FRAMES_IN_FLIGHT, limit + 1);
      }
    },
  };
};
