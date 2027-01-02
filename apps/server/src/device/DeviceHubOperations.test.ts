import { expect, it } from "@effect/vitest";
import { DeviceHostId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";

const simulator = (id: string, name: string) => ({
  id,
  name,
  version: "iOS 27.3",
  platform: "ios",
  booted: true,
  physical: false,
});

const operations = (simctl: { stdout: string; code: number }) =>
  makeDeviceHubOperations({
    hostId: DeviceHostId.make("local"),
    origin: "http://hub",
    http: HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({
            simulators: [
              simulator("A", "iPhone 18 Pro – ClimaDay 1.3"),
              simulator("B", "Unknown type"),
              simulator("C", "Missing type"),
            ],
            emulators: [],
          }),
        ),
      ),
    ),
    run: (command, args) =>
      Effect.succeed(
        command === "xcrun" && args.join(" ") === "simctl list -j"
          ? { ...simctl, stderr: "" }
          : { stdout: "", stderr: "", code: 1 },
      ),
    platformAvailable: () => Effect.succeed(false),
  });

it.effect("names a renamed simulator's hardware from its device type", () =>
  Effect.gen(function* () {
    const { devices } = yield* operations({
      code: 0,
      stdout: JSON.stringify({
        devicetypes: [
          {
            identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro",
            name: "iPhone 18 Pro",
          },
        ],
        devices: {
          "com.apple.CoreSimulator.SimRuntime.iOS-27-3": [
            {
              udid: "A",
              deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro",
            },
            { udid: "B", deviceTypeIdentifier: "com.apple.CoreSimulator.SimDeviceType.Gone" },
            { udid: "C" },
          ],
        },
      }),
    }).list;
    expect(devices.map((device) => [device.name, device.model])).toEqual([
      ["iPhone 18 Pro – ClimaDay 1.3", "iPhone 18 Pro"],
      ["Unknown type", undefined],
      ["Missing type", undefined],
    ]);
  }),
);

it.effect("still lists simulators when simctl cannot describe them", () =>
  Effect.gen(function* () {
    for (const code of [1, 124]) {
      const { devices } = yield* operations({ code, stdout: "" }).list;
      expect(devices.map((device) => [device.id, device.name, device.model])).toEqual([
        ["A", "iPhone 18 Pro – ClimaDay 1.3", undefined],
        ["B", "Unknown type", undefined],
        ["C", "Missing type", undefined],
      ]);
    }
  }),
);
