import * as NodeDgram from "node:dgram";
import { expect, it } from "@effect/vitest";
import { ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { SonyAction } from "@t3tools/contracts/sonyHomeTheater";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as ServerSettings from "./serverSettings.ts";
import * as SonyHomeTheater from "./SonyHomeTheater.ts";

const isSettingsPatch = Schema.is(ServerSettingsPatch);
const address = "192.168.1.50";
const layer = SonyHomeTheater.layer.pipe(Layer.provideMerge(ServerSettings.layerTest()));

it.effect("only contacts the explicitly configured speaker and stops on disable", () =>
  Effect.gen(function* () {
    using fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
    const settings = yield* ServerSettings.ServerSettingsService;
    const sony = yield* SonyHomeTheater.SonyHomeTheater;
    for (const sonySpeakerAddress of [
      "127.0.0.1",
      "169.254.169.254",
      "8.8.8.8",
      "192.168.1.1:80",
      "10.1.1.256",
      "10.0.0.01",
      "http://10.0.0.1",
    ]) {
      expect(isSettingsPatch({ sonySpeakerAddress })).toBe(false);
    }
    const read = sony.control({ expectedAddress: address, action: "refresh" }).pipe(Effect.flip);
    expect(yield* read).toMatchObject({ reason: "configuration" });
    yield* settings.updateSettings({ sonySpeakerAddress: "10.0.0.1" });
    expect(yield* read).toMatchObject({ reason: "configuration" });
    const configure = (expectedAddress: string | null, next: string | null) =>
      sony.setup({ action: "configure", expectedAddress, address: next });
    expect(yield* configure(null, address).pipe(Effect.flip)).toMatchObject({
      reason: "configuration",
    });
    expect((yield* settings.getSettings).sonySpeakerAddress).toBe("10.0.0.1");
    yield* configure("10.0.0.1", address);
    expect((yield* settings.getSettings).sonySpeakerAddress).toBe(address);
    yield* configure(address, null);
    expect(yield* read).toMatchObject({ reason: "configuration" });
    expect(fetch).not.toHaveBeenCalled();
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "respects Sony input availability, standby and limits, then reads back a subwoofer step",
  () =>
    Effect.gen(function* () {
      let standby = false;
      let subwoofer = 11;
      const writes: unknown[] = [];
      using fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        expect(String(url)).toMatch(
          /^http:\/\/192\.168\.1\.50:10000\/sony\/(audio|system|avContent)$/,
        );
        expect(init?.redirect).toBe("error");
        const request = JSON.parse(String(init?.body)) as { method: string; params: unknown };
        switch (request.method) {
          case "getVolumeInformation":
            return Response.json({ result: [[{ volume: 20, maxVolume: 20, mute: "off" }]] });
          case "getPlayingContentInfo":
            return Response.json({ result: [[{ title: "Track", artist: "Artist" }]] });
          case "getAvailablePlaybackFunction":
            return Response.json({
              result: [
                [
                  {
                    functions: [
                      { function: "pause", isAvailable: true },
                      { function: "next", isAvailable: false },
                      { function: "fwdScan", isAvailable: true },
                    ],
                  },
                ],
              ],
            });
          case "getPowerStatus":
            return Response.json({ result: [{ status: standby ? "standby" : "active" }] });
          case "getSoundSettings":
            return Response.json({
              result: [
                [
                  { target: "subwooferLevel", currentValue: String(subwoofer) },
                  { target: "rearspeakerLevel", currentValue: "7", isAvailable: false },
                ],
              ],
            });
          default:
            writes.push(request);
            subwoofer++;
            return Response.json({ result: [] });
        }
      });
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ sonySpeakerAddress: address });
      const sony = yield* SonyHomeTheater.SonyHomeTheater;
      const run = (action: SonyAction) => sony.control({ expectedAddress: address, action });
      standby = true;
      expect(yield* run("mute").pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      standby = false;
      expect(yield* run("subwooferUp")).toMatchObject({ subwoofer: 12, rear: null });
      for (const action of ["rearDown", "volumeUp", "subwooferUp"] as const) {
        expect(yield* run(action).pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      }
      expect(yield* run("next").pipe(Effect.flip)).toMatchObject({ reason: "unavailable" });
      expect(yield* run("pause")).toMatchObject({ playback: ["pause"], track: "Track · Artist" });
      expect(writes).toMatchObject([
        {
          method: "setSoundSettings",
          params: [{ settings: [{ target: "subwooferLevel", value: "12" }] }],
        },
        { method: "pausePlayingContent" },
      ]);
      fetch.mockRejectedValue(new Error("offline"));
      expect(yield* run("refresh").pipe(Effect.flip)).toMatchObject({ reason: "connection" });
    }).pipe(Effect.provide(layer)),
);

it.effect("only identifies private Sony SSDP senders once and ignores LOCATION", () =>
  Effect.gen(function* () {
    const sent = Promise.withResolvers<void>();
    using send = vi.spyOn(NodeDgram.Socket.prototype, "send").mockImplementation(function (
      this: NodeDgram.Socket,
    ) {
      const packet = Buffer.from(
        "HTTP/1.1 200 OK\r\nST: urn:schemas-sony-com:service:ScalarWebAPI:1\r\nLOCATION: http://8.8.8.8/\r\n\r\n",
      );
      for (const ip of ["8.8.8.8", "169.254.169.254", "127.0.0.1", address, address]) {
        this.emit("message", packet, { address: ip });
      }
      sent.resolve();
    });
    using fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json({ result: [{ serverName: "Living room", serialNumber: "secret" }] }),
      );
    const sony = yield* SonyHomeTheater.SonyHomeTheater;
    const result = yield* sony
      .setup({ action: "discover", expectedAddress: null })
      .pipe(Effect.forkChild);
    yield* Effect.promise(() => sent.promise);
    yield* TestClock.adjust("3500 millis");
    expect(yield* Fiber.join(result)).toEqual([{ address, name: "Living room" }]);
    expect(send).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(String(url)).toBe("http://192.168.1.50:10000/sony/system");
      expect(init?.redirect).toBe("error");
    }
  }).pipe(Effect.provide(layer)),
);
