import { expect, it } from "@effect/vitest";

import { makePreviewFrameWindow } from "./PreviewFrameWindow.ts";

const FRAME_INTERVAL_MS = 33;

// Offers a frame every 33 ms to a link that takes `transferMs` to carry each one and
// `latencyMs` to return its ack, the way the stream route does: send while the window
// allows, otherwise keep only the newest frame until an ack makes room.
const makeLink = (link: { readonly latencyMs: number; readonly transferMs: number }) => {
  const window = makePreviewFrameWindow();
  const acks: Array<number> = [];
  let linkFreeAt = 0;
  let waiting = false;
  let now = 0;
  let sent = 0;
  let queued = 0;
  const send = () => {
    sent += 1;
    if (acks.length > 0) queued += 1;
    window.sent(now);
    linkFreeAt = Math.max(linkFreeAt, now) + link.transferMs;
    acks.push(linkFreeAt + link.latencyMs);
  };
  const deliverAcks = () => {
    while (acks.length > 0 && acks[0]! <= now) {
      acks.shift();
      window.acked(now);
      if (waiting && window.canSend(now)) {
        waiting = false;
        send();
      }
    }
  };
  return {
    /** Streams for `ms`: frames sent, frames sent behind another, and the most unacked at once. */
    stream: (ms: number) => {
      const until = now + ms;
      const sentBefore = sent;
      const queuedBefore = queued;
      let mostInFlight = 0;
      for (; now < until; now += 1) {
        deliverAcks();
        if (now % FRAME_INTERVAL_MS === 0) {
          if (!waiting && window.canSend(now)) send();
          else waiting = true;
        }
        mostInFlight = Math.max(mostInFlight, acks.length);
      }
      return { sent: sent - sentBefore, queued: queued - queuedBefore, mostInFlight };
    },
    idle: (ms: number) => {
      now += ms;
      deliverAcks();
      now += FRAME_INTERVAL_MS - (now % FRAME_INTERVAL_MS);
    },
    change: (next: typeof link) => {
      link = next;
    },
  };
};

it("a fast link with a long round trip carries every frame instead of one per round trip", () => {
  const link = makeLink({ latencyMs: 200, transferMs: 2 });
  link.stream(3_000);
  // One frame per 202 ms round trip would be 50 frames; the page offers 303.
  expect(link.stream(10_000).sent).toBeGreaterThan(290);
});

it("a slow link carries one frame at a time and is tried for a second ever less often", () => {
  const link = makeLink({ latencyMs: 10, transferMs: 320 });
  // Each try queues two frames: one behind the frame on the wire, one behind that.
  const first = link.stream(60_000);
  expect(first.mostInFlight).toBe(2);
  expect(first.queued).toBe(6);
  const later = link.stream(120_000);
  expect(later.mostInFlight).toBe(2);
  expect(later.queued).toBe(4);
});

it("a link that gets slower loses its window when frames start to queue", () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2 });
  expect(link.stream(3_000).mostInFlight).toBeGreaterThan(2);
  link.change({ latencyMs: 80, transferMs: 320 });
  link.stream(3_000);
  expect(link.stream(4_000).mostInFlight).toBe(1);
});

it("an idle link is measured again before it carries more than one frame", () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2 });
  expect(link.stream(3_000).mostInFlight).toBeGreaterThan(2);
  link.idle(10_000);
  link.change({ latencyMs: 10, transferMs: 320 });
  // Six frames are offered before the first ack returns after 330 ms.
  expect(link.stream(6 * FRAME_INTERVAL_MS).mostInFlight).toBe(1);
});
