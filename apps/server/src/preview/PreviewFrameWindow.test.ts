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
  const send = () => {
    sent += 1;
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
    // `replyBacklog` is the most images a reply written at any moment would have waited
    // behind; one frame at a time, as before pipelining, makes it 1.
    stream: (ms: number) => {
      const until = now + ms;
      const sentBefore = sent;
      let mostInFlight = 0;
      let replyBacklog = 0;
      for (; now < until; now += 1) {
        deliverAcks();
        if (now % FRAME_INTERVAL_MS === 0) {
          if (!waiting && window.canSend(now)) send();
          else waiting = true;
        }
        mostInFlight = Math.max(mostInFlight, acks.length);
        const unsent = acks.filter((ackAt) => ackAt - link.latencyMs > now).length;
        replyBacklog = Math.max(replyBacklog, unsent);
      }
      return { sent: sent - sentBefore, mostInFlight, replyBacklog };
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

it("a slow link is tried for a second frame once and replies never wait behind two again", () => {
  const link = makeLink({ latencyMs: 10, transferMs: 320 });
  // The only try puts one image behind the frame on the wire.
  expect(link.stream(2_000).replyBacklog).toBe(2);
  expect(link.stream(180_000).replyBacklog).toBe(1);
  link.idle(10_000);
  expect(link.stream(60_000).replyBacklog).toBe(1);
});

it("a link that failed is tried again once its round trips show it got faster", () => {
  const link = makeLink({ latencyMs: 10, transferMs: 320 });
  link.stream(10_000);
  link.change({ latencyMs: 200, transferMs: 2 });
  link.stream(3_000);
  expect(link.stream(10_000).sent).toBeGreaterThan(290);
});

it("a link that gets slower loses its window and is tried once more, not again", () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2 });
  expect(link.stream(3_000).mostInFlight).toBeGreaterThan(2);
  link.change({ latencyMs: 80, transferMs: 320 });
  // Frames already admitted queue until their late acks halve the window.
  link.stream(3_000);
  // The old round trips are forgotten within 10 s, and the one try follows 5 s later.
  expect(link.stream(17_000).replyBacklog).toBe(2);
  expect(link.stream(120_000).replyBacklog).toBe(1);
});

it("an idle link is measured again before it carries more than one frame", () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2 });
  expect(link.stream(3_000).mostInFlight).toBeGreaterThan(2);
  link.idle(10_000);
  link.change({ latencyMs: 10, transferMs: 320 });
  // Six frames are offered before the first ack returns after 330 ms.
  expect(link.stream(6 * FRAME_INTERVAL_MS).mostInFlight).toBe(1);
});
