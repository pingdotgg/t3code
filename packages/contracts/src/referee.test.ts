import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { REFEREE_MODE_AUTO_COMMAND, RefereeStatus, refereeModeKind } from "./referee.ts";

const decode = Schema.decodeUnknownOption(RefereeStatus);

const present = {
  status: "present",
  mode: { name: "2", kind: "no-new-jobs", held: true, reason: "manual", admitJobs: false },
  memory: { budgetBytes: 268435456, freeBytes: 0 },
  runningCount: 0,
  runningGateCount: 0,
  running: [],
  queuedCount: 1,
  queue: [
    {
      id: "job",
      kind: "gate",
      sessionLabel: "",
      cwd: "",
      position: 1,
      blocking: "mode",
      reason: "manual hold",
      enqueuedAt: "2026-12-03T16:22:08Z",
    },
  ],
};

describe("referee contract", () => {
  it.each([
    ["1-desk", "desk"],
    ["1", "desk"],
    ["1-game", "game"],
    ["2", "no-new-jobs"],
    ["3", "full"],
    ["4", "other"],
    ["", "other"],
    ["constructor", "other"],
  ])("maps dp mode %j to %j", (name, kind) => {
    expect(refereeModeKind(name)).toBe(kind);
  });

  it("exposes the command syntax dp accepts", () => {
    expect(REFEREE_MODE_AUTO_COMMAND).toBe("dp referee mode set auto");
  });

  it.each([
    present,
    { status: "unreadable" },
    { status: "absent", reason: "mac" },
    { status: "absent", reason: "unsupported-platform" },
    { status: "absent", reason: "not-running" },
    { status: "absent", reason: "dp-missing" },
  ])("decodes %j", (payload) => {
    expect(decode(payload)).toEqual(Option.some(payload));
  });

  it.each([
    ["missing mode", { ...present, mode: undefined }],
    ["unknown status", { status: "unknown" }],
    ["absent without a reason", { status: "absent" }],
    ["unknown absence reason", { status: "absent", reason: "unknown" }],
    ["negative count", { ...present, runningCount: -1 }],
    ["zero queue position", { ...present, queue: [{ ...present.queue[0], position: 0 }] }],
    ["unknown blocking reason", { ...present, queue: [{ ...present.queue[0], blocking: "cpu" }] }],
  ])("rejects %s", (_case, payload) => {
    expect(decode(payload)).toEqual(Option.none());
  });
});
