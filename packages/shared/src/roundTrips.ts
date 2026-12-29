/** Browsers report connections with about this round trip as "3g" or worse. */
export const CONSTRAINED_ROUND_TRIP_MS = 250;
const SAMPLES = 4;

/**
 * Estimates a link's round trip from exchanges that happen anyway. Each sample also holds the time
 * the peer worked and any queueing, so the fastest recent one is the closest to the link itself.
 */
export function makeRoundTrips() {
  const samples: Array<number> = [];
  const fastest = () => (samples.length === 0 ? 0 : Math.min(...samples));
  return {
    record: (milliseconds: number) => {
      samples.push(milliseconds);
      if (samples.length > SAMPLES) samples.shift();
    },
    /** Zero until something was measured. */
    fastest,
    isConstrained: () => fastest() >= CONSTRAINED_ROUND_TRIP_MS,
  };
}
