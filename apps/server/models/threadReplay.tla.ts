const LAST_SEQUENCE = 4;

let committed = 1;
let unpublished: number[] = [];

let resumeAfter = 0;
let phase: "idle" | "start" | "subscribed" | "replaying" | "live" = "idle";
let subscription: number[] | null = null;
let throughSequence = 0;
let replayed = 0;

let clientSequence = 0;
let applied: number[] = [];

const receive = (sequence: number) => {
  if (sequence <= clientSequence) return;
  applied = [...applied, sequence];
  clientSequence = sequence;
};

export const commit = () => {
  if (committed >= LAST_SEQUENCE || unpublished.length > 0) return;
  committed += 1;
  unpublished = [...unpublished, committed];
};

export const publish = (index: 0 | 1) => {
  if (index >= unpublished.length) return;
  const sequence = unpublished[index];
  unpublished = unpublished.filter((_, position) => position !== index);
  if (subscription !== null) subscription = [...subscription, sequence];
};

export const resume = (after: 0 | 1) => {
  if (phase !== "idle") return;
  resumeAfter = after;
  clientSequence = after;
  phase = "start";
};

export const subscribe = () => {
  if (phase !== "start") return;
  subscription = [];
  phase = "subscribed";
};

export const readHighWater = () => {
  if (phase !== "subscribed") return;
  throughSequence = Math.max(committed, resumeAfter);
  replayed = resumeAfter;
  phase = "replaying";
};

export const deliverReplay = () => {
  if (phase !== "replaying") return;
  if (replayed >= throughSequence) {
    phase = "live";
    return;
  }
  replayed += 1;
  receive(replayed);
};

export const deliverLive = () => {
  if (phase !== "live" || subscription === null || subscription.length === 0) return;
  const sequence = subscription[0];
  subscription = subscription.slice(1);
  if (sequence > throughSequence) receive(sequence);
};

export const clientHoldsEveryEventInOrder = () =>
  applied.every((sequence, position) => sequence === resumeAfter + 1 + position) &&
  (phase !== "live" ||
    unpublished.length > 0 ||
    (subscription !== null && subscription.length > 0) ||
    clientSequence === committed);
