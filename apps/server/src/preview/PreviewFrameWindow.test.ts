import { expect, it } from "@effect/vitest";

import { makePreviewFrameWindow } from "./PreviewFrameWindow.ts";

const FRAME_INTERVAL_MS = 33;
const FRAME_BYTES = 40_000;

interface Link {
  readonly latencyMs: number;
  readonly transferMs: number;
  /** Every nth ack arrives this much later. */
  readonly lateAck?: { readonly every: number; readonly ms: number };
}

// Offers a frame every 33 ms to a link that takes `transferMs` to carry each one and
// `latencyMs` to return its ack, the way the stream route does: send when the window allows,
// with an empty probe ahead on an idle link, otherwise keep only the newest frame.
const makeLink = (link: Link) => {
  const window = makePreviewFrameWindow();
  const acks: Array<{ readonly at: number; readonly image: boolean }> = [];
  let linkFreeAt = 0;
  let waiting = false;
  let now = 0;
  let sent = 0;
  let acked = 0;
  const write = (bytes: number) => {
    window.sent(now, bytes);
    linkFreeAt = Math.max(linkFreeAt, now) + (bytes === 0 ? 0 : link.transferMs);
    acked += 1;
    const late = link.lateAck && acked % link.lateAck.every === 0 ? link.lateAck.ms : 0;
    acks.push({
      at: Math.max(acks.at(-1)?.at ?? 0, linkFreeAt + link.latencyMs + late),
      image: bytes > 0,
    });
  };
  const send = () => {
    sent += 1;
    if (window.idle()) write(0);
    write(FRAME_BYTES);
  };
  const deliverAcks = () => {
    while (acks.length > 0 && acks[0]!.at <= now) {
      acks.shift();
      window.acked(now);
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
        if (now % FRAME_INTERVAL_MS === 0) waiting = true;
        if (waiting && window.canSend(now)) {
          waiting = false;
          send();
        }
        mostInFlight = Math.max(mostInFlight, acks.filter((ack) => ack.image).length);
        const serializedAt = linkFreeAt;
        replyBacklog = Math.max(
          replyBacklog,
          serializedAt > now ? Math.ceil((serializedAt - now) / link.transferMs) : 0,
        );
      }
      return { sent: sent - sentBefore, mostInFlight, replyBacklog };
    },
    idle: (ms: number) => {
      waiting = false;
      const until = now + ms;
      for (; now < until || now % FRAME_INTERVAL_MS !== 0; now += 1) deliverAcks();
    },
    change: (next: Link) => {
      link = next;
    },
  };
};

it("a fast link with a long round trip carries every frame instead of one per round trip", () => {
  const link = makeLink({ latencyMs: 200, transferMs: 2 });
  link.stream(1_000);
  // One frame per 202 ms round trip would be 50 frames; the page offers 303.
  expect(link.stream(10_000).sent).toBeGreaterThan(290);
});

it("a reply on a slow link never waits behind a second image, from the first frame on", () => {
  const link = makeLink({ latencyMs: 10, transferMs: 320 });
  const streamed = link.stream(180_000);
  expect(streamed.replyBacklog).toBe(1);
  // No slower than one frame per round trip, which is 545 frames.
  expect(streamed.sent).toBeGreaterThanOrEqual(545);
  link.idle(10_000);
  expect(link.stream(60_000).replyBacklog).toBe(1);
});

it("a link that gets slower stops carrying more than one image once its acks say so", () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2 });
  expect(link.stream(3_000).mostInFlight).toBeGreaterThan(2);
  link.change({ latencyMs: 80, transferMs: 320 });
  // Frames already sent queue; the first late ack ends it.
  link.stream(3_000);
  expect(link.stream(120_000).replyBacklog).toBe(1);
});

it("a link that gets faster carries every frame again", () => {
  const link = makeLink({ latencyMs: 80, transferMs: 320 });
  link.stream(10_000);
  link.change({ latencyMs: 80, transferMs: 2 });
  link.stream(3_000);
  expect(link.stream(10_000).sent).toBeGreaterThan(290);
});

it("an idle link is measured again before it carries more than one image", () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2 });
  expect(link.stream(3_000).mostInFlight).toBeGreaterThan(2);
  link.idle(10_000);
  link.change({ latencyMs: 10, transferMs: 320 });
  // Six frames are offered before the first ack returns after 330 ms.
  expect(link.stream(6 * FRAME_INTERVAL_MS).mostInFlight).toBe(1);
  expect(link.stream(60_000).replyBacklog).toBe(1);
});

it("late acks cost a jittery link a few frames, not its window", () => {
  const link = makeLink({ latencyMs: 80, transferMs: 2, lateAck: { every: 30, ms: 60 } });
  let sent = 0;
  for (let cycle = 0; cycle < 12; cycle += 1) {
    sent += link.stream(5_000).sent;
    link.idle(5_000);
  }
  // 12 bursts of 152 frames are offered; one frame per round trip would be 61 each.
  expect(sent).toBeGreaterThan(12 * 152 * 0.9);
});

it("a late probe ack does not pass for a slow link's latency", () => {
  const link = makeLink({ latencyMs: 10, transferMs: 320, lateAck: { every: 7, ms: 60 } });
  let replyBacklog = 0;
  for (let cycle = 0; cycle < 30; cycle += 1) {
    replyBacklog = Math.max(replyBacklog, link.stream(1_000).replyBacklog);
    link.idle(1_000);
  }
  expect(replyBacklog).toBe(1);
});
