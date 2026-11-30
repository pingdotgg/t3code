import { KinChatError, type KinAppRequirement } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { kinAppGate } from "./kinAppGate.ts";

const requirement = (minimumLevel: number | null, link: string | null = null) =>
  AsyncResult.success<KinAppRequirement>({ minimumLevel, link, hostVersion: "0.0.1" });
const failed = (cause: Cause.Cause<unknown>) =>
  AsyncResult.failure<KinAppRequirement, unknown>(cause);
const testflight = "https://testflight.example.com/join/invented";

describe("kinAppGate", () => {
  it.each([
    ["the requirement is still on its way", AsyncResult.initial(true), 1, { _tag: "checking" }],
    ["the host sets no minimum", requirement(null), 1, { _tag: "ok" }],
    ["this app is at the minimum", requirement(2), 2, { _tag: "ok" }],
    ["this app is above the minimum", requirement(2), 3, { _tag: "ok" }],
    [
      "this app is below the minimum",
      requirement(3, testflight),
      2,
      { _tag: "updateNeeded", link: testflight, minimumLevel: 3 },
    ],
    [
      "this app is below and the host has no link",
      requirement(3),
      2,
      { _tag: "updateNeeded", link: null, minimumLevel: 3 },
    ],
    [
      "the host predates the requirement",
      failed(Cause.die(new Error("Unknown request tag: kin.app.requirement"))),
      1,
      { _tag: "hostOlder" },
    ],
    [
      "the requirement could not be read",
      failed(Cause.fail(new KinChatError({ reason: "unavailable", message: "down" }))),
      1,
      { _tag: "ok" },
    ],
  ] as const)("%s", (_, result, ownLevel, gate) => {
    expect(kinAppGate({ requirement: result, ownLevel })).toEqual(gate);
  });
});
