import { it } from "@effect/vitest";
import { LOCAL_DEVICE_HOST_ID } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";

it.effect("a stuck iOS simulator boot fails as a timeout before the MCP client gives up", () =>
  Effect.gen(function* () {
    const devices = makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http: HttpClient.make(() => Effect.never),
      run: () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
      platformAvailable: () => Effect.succeed(true),
    });
    const boot = yield* devices
      .boot({
        platform: "ios",
        id: "simulator",
        name: "iPhone",
        version: "26.0",
        booted: false,
        physical: false,
      })
      .pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("131 seconds");
    const error = yield* Fiber.join(boot);
    expect(error).toMatchObject({ _tag: "DeviceBootError", reason: "timeout" });
    expect(error.message).toContain("did not respond within 130 seconds");
  }),
);
