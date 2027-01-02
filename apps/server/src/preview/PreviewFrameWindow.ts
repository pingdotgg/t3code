const MAX_FRAMES_IN_FLIGHT = 6;
const STALE_AFTER_MS = 2_000;
const FRAME_INTERVAL_MS = 33;
const FRAMES_TO_SWITCH = 2;

// Whether a viewer's link is fast: it carries a frame in less time than frames arrive, so
// several can be unacked without one waiting behind another. An empty message sent ahead of
// a frame on an idle link returns in the link's latency; what the frame takes beyond that is
// its transfer time. Any other link gets one frame at a time, as before this existed.
export const makePreviewFrameWindow = () => {
  let lastAckAt = Number.NEGATIVE_INFINITY;
  let latency = Number.POSITIVE_INFINITY;
  let fast = false;
  let contrary = 0;
  let slowFrames = 0;
  const inFlight: Array<{ readonly sentAt: number; readonly probe: boolean }> = [];

  const forgetStale = (now: number) => {
    if (now - lastAckAt <= STALE_AFTER_MS) return;
    latency = Number.POSITIVE_INFINITY;
    fast = false;
    contrary = 0;
    slowFrames = 0;
  };

  return {
    /** An idle link can be measured: send an empty message and report it before the frame. */
    idle: () => inFlight.length === 0,
    fast: () => fast,
    /** Measured as slow; a link not measured yet is neither fast nor slow. */
    slow: () => slowFrames >= FRAMES_TO_SWITCH,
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
      if (!Number.isFinite(latency)) return "frame" as const;
      // One frame does not decide: a late ack is not a slow link, and an empty message
      // whose ack was held up until its image arrived makes a slow link look fast.
      const keepsUp = roundTrip - latency <= FRAME_INTERVAL_MS;
      slowFrames = keepsUp ? 0 : slowFrames + 1;
      if (keepsUp === fast) {
        contrary = 0;
      } else if (++contrary >= FRAMES_TO_SWITCH) {
        fast = !fast;
        contrary = 0;
      }
      return "frame" as const;
    },
  };
};
