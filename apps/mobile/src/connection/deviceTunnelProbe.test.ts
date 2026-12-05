import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { probeDeviceTunnel } from "./deviceTunnelProbe.ts";

class FakeXhr {
  readyState = 0;
  status = 0;
  onreadystatechange: XMLHttpRequest["onreadystatechange"] = null;
  onload: XMLHttpRequest["onload"] = null;
  onerror: XMLHttpRequest["onerror"] = null;
  ontimeout: XMLHttpRequest["ontimeout"] = null;
  onabort: XMLHttpRequest["onabort"] = null;
  opened: readonly [string, string, boolean | undefined] | null = null;
  headers: Record<string, string> = {};
  sent = false;
  aborted = 0;

  open(method: string, url: string, async?: boolean) {
    this.opened = [method, url, async];
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  send() {
    this.sent = true;
  }

  abort() {
    this.aborted += 1;
    this.onabort?.call(this as never, undefined as never);
  }

  emitHeaders(status: number) {
    this.readyState = 2;
    this.status = status;
    this.onreadystatechange?.call(this as never, undefined as never);
  }

  emitError() {
    this.onerror?.call(this as never, undefined as never);
  }
}

describe("probeDeviceTunnel", () => {
  it.effect("marks answered at HEADERS_RECEIVED and aborts an unfinished body", () =>
    Effect.gen(function* () {
      const xhr = new FakeXhr();
      const fiber = yield* Effect.forkChild(probeDeviceTunnel(() => xhr));
      yield* Effect.yieldNow;

      expect(xhr.opened).toEqual(["GET", "http://100.100.100.100/", true]);
      expect(xhr.headers["Cache-Control"]).toBe("no-store");
      expect(xhr.sent).toBe(true);

      // Headers arrive with an HTTP status, while the response body never finishes.
      xhr.emitHeaders(200);

      expect(yield* Fiber.join(fiber)).toBe("answered");
      expect(xhr.aborted).toBe(1);
    }),
  );

  it.effect("counts any positive HTTP status (even an error status) as answered", () =>
    Effect.gen(function* () {
      const xhr = new FakeXhr();
      const fiber = yield* Effect.forkChild(probeDeviceTunnel(() => xhr));
      yield* Effect.yieldNow;

      xhr.emitHeaders(404);

      expect(yield* Fiber.join(fiber)).toBe("answered");
      expect(xhr.aborted).toBe(1);
    }),
  );

  it.effect("returns silent on network error without aborting", () =>
    Effect.gen(function* () {
      const xhr = new FakeXhr();
      const fiber = yield* Effect.forkChild(probeDeviceTunnel(() => xhr));
      yield* Effect.yieldNow;

      xhr.emitError();

      expect(yield* Fiber.join(fiber)).toBe("silent");
      expect(xhr.aborted).toBe(0);
    }),
  );

  it.effect("aborts the in-flight XHR when interrupted (e.g. by the 2 s timeout)", () =>
    Effect.gen(function* () {
      const xhr = new FakeXhr();
      const fiber = yield* Effect.forkChild(probeDeviceTunnel(() => xhr));
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(fiber);

      expect(xhr.aborted).toBe(1);
    }),
  );
});
