const MAX_FRAMES_IN_FLIGHT = 6;
const STALE_AFTER_MS = 2_000;
const FRAME_INTERVAL_MS = 33;
const SLOW_FRAMES_TO_LEAVE = 2;

// Whether a viewer's link is fast: it carries a frame in less time than frames arrive, so
// several can be unacked without one waiting behind another. An empty message sent ahead of
// a frame on an idle link returns in the link's latency; what the frame takes beyond that is
// its transfer time. Any other link gets one frame at a time, as before this existed.
export const makePreviewFrameWindow = () => {
  let lastAckAt = Number.NEGATIVE_INFINITY;
  let latency = Number.POSITIVE_INFINITY;
  let fast = false;
  let slowFrames = 0;
  const inFlight: Array<{ readonly sentAt: number; readonly probe: boolean }> = [];

  const forgetStale = (now: number) => {
    if (now - lastAckAt <= STALE_AFTER_MS) return;
    latency = Number.POSITIVE_INFINITY;
    fast = false;
    slowFrames = 0;
  };

  return {
    /** An idle link can be measured: send an empty message and report it before the frame. */
    idle: () => inFlight.length === 0,
    fast: () => fast,
    canSend: (now: number) => {
      forgetStale(now);
      if (inFlight.length === 0) return true;
      return fast && inFlight.filter((sent) => !sent.probe).length < MAX_FRAMES_IN_FLIGHT;
    },
    sent: (now: number, probe: boolean) => {
      inFlight.push({ sentAt: now, probe });
    },
    /** Which of the sent messages the viewer's ack answers. */
    acked: (now: number) => {
      const acked = inFlight.shift();
      if (acked === undefined) return undefined;
      forgetStale(now);
      lastAckAt = now;
      const roundTrip = now - acked.sentAt;
      if (acked.probe) {
        latency = roundTrip;
        return "probe" as const;
      }
      // One late ack is not a slow link; a link that became slow delays every frame.
      if (roundTrip - latency <= FRAME_INTERVAL_MS) {
        fast = true;
        slowFrames = 0;
      } else if (++slowFrames >= SLOW_FRAMES_TO_LEAVE) {
        fast = false;
      }
      return "frame" as const;
    },
  };
};
