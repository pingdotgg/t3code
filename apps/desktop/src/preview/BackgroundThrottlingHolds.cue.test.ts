import * as NodeEvents from "node:events";
import { describe, expect, it } from "vite-plus/test";

import { holdBackgroundThrottlingOff } from "../window/backgroundThrottling.ts";
import { keepDrivenGuestPainting } from "./BackgroundThrottlingHolds.ts";

let nextId = 1;

function makeContents(host: unknown = null) {
  let throttled = true;
  const contents = Object.assign(new NodeEvents.EventEmitter(), {
    id: nextId++,
    hostWebContents: host,
    setBackgroundThrottling: (allowed: boolean) => {
      throttled = allowed;
    },
  });
  return { contents: contents as never, emitter: contents, throttled: () => throttled };
}

describe("keepDrivenGuestPainting", () => {
  it("leaves throttling alone outside Windows", () => {
    const host = makeContents();
    const guest = makeContents(host.contents);
    keepDrivenGuestPainting(guest.contents, true, "darwin");
    keepDrivenGuestPainting(guest.contents, true, "linux");
    expect(guest.throttled()).toBe(true);
    expect(host.throttled()).toBe(true);
  });

  it("keeps the app window unthrottled until its last driven guest is released", () => {
    const host = makeContents();
    const first = makeContents(host.contents);
    const second = makeContents(host.contents);

    keepDrivenGuestPainting(first.contents, true, "win32");
    keepDrivenGuestPainting(second.contents, true, "win32");
    expect([first.throttled(), second.throttled(), host.throttled()]).toEqual([
      false,
      false,
      false,
    ]);

    keepDrivenGuestPainting(first.contents, false, "win32");
    expect([first.throttled(), host.throttled()]).toEqual([true, false]);

    keepDrivenGuestPainting(second.contents, false, "win32");
    expect([second.throttled(), host.throttled()]).toEqual([true, true]);
  });

  it("releases the app window when a driven guest is destroyed", () => {
    const host = makeContents();
    const guest = makeContents(host.contents);

    keepDrivenGuestPainting(guest.contents, true, "win32");
    guest.emitter.emit("destroyed");
    expect(host.throttled()).toBe(true);
  });

  it("stays unthrottled until both frame capture and the drive end", () => {
    const host = makeContents();
    const guest = makeContents(host.contents);

    keepDrivenGuestPainting(guest.contents, true, "win32");
    holdBackgroundThrottlingOff(guest.contents, "frame-capture", true);
    keepDrivenGuestPainting(guest.contents, false, "win32");
    expect(guest.throttled()).toBe(false);
    holdBackgroundThrottlingOff(guest.contents, "frame-capture", false);
    expect(guest.throttled()).toBe(true);
  });
});
