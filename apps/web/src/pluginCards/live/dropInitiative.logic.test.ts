import {
  PluginCardError,
  type PluginDispatchReadiness,
  type PluginLiveState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  dropOutcome,
  dropReasonInput,
  initiativeDropAvailability,
  type DropOutcome,
} from "./dropInitiative.logic";

describe("dropReasonInput", () => {
  it.each([
    ["", { reason: null, tooLong: false }],
    ["   \n\t ", { reason: null, tooLong: false }],
    ["  superseded by beta \n", { reason: "superseded by beta", tooLong: false }],
    ["a".repeat(500), { reason: "a".repeat(500), tooLong: false }],
    [`  ${"a".repeat(500)}  `, { reason: "a".repeat(500), tooLong: false }],
    ["a".repeat(501), { reason: null, tooLong: true }],
    [`  ${"a".repeat(501)}  `, { reason: null, tooLong: true }],
  ])("reads %j as %j", (raw, expected) => {
    expect(dropReasonInput(raw)).toStrictEqual(expected);
  });
});

describe("dropOutcome", () => {
  const failed = (reason: PluginCardError["reason"]) =>
    AsyncResult.fail(new PluginCardError({ reason }));

  it.each([
    ["success", AsyncResult.success({ slug: "alpha" }), { kind: "dropped" }],
    ["initiative-closed", failed("initiative-closed"), { kind: "already-closed" }],
    ["dp-failed", failed("dp-failed"), { kind: "failed", message: "Couldn't record your answer." }],
    [
      "dp-missing",
      failed("dp-missing"),
      { kind: "failed", message: "The tool for recording answers is missing on this machine." },
    ],
    [
      "drop-in-progress",
      failed("drop-in-progress"),
      { kind: "failed", message: "This initiative is already being dropped." },
    ],
    ["interrupted", AsyncResult.failure(Cause.interrupt()), { kind: "unknown" }],
    ["a transport error", AsyncResult.fail(new Error("socket closed")), { kind: "unknown" }],
    ["a defect", AsyncResult.failure(Cause.die(new Error("boom"))), { kind: "unknown" }],
  ] satisfies ReadonlyArray<readonly [string, Parameters<typeof dropOutcome>[0], DropOutcome]>)(
    "maps %s",
    (_name, result, expected) => {
      expect(dropOutcome(result)).toStrictEqual(expected);
    },
  );
});

describe("initiativeDropAvailability", () => {
  const readiness = (status: PluginDispatchReadiness["dp"]["status"]): PluginDispatchReadiness => ({
    checkedAt: "2026-11-21T09:00:00Z",
    dp: { status, path: null, version: null, minimumVersion: "1.0.0", detail: null },
    tmux: { available: true, version: null, reason: null },
    claude: { found: true, version: null },
    messaging: { usable: true, reason: null },
    steering: { available: true, reason: null },
  });
  const live = (overrides: Partial<PluginLiveState> = {}): PluginLiveState => ({
    asOf: "2026-11-21T09:00:00Z",
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
    runs: [],
    ...overrides,
  });
  const { runs: _runs, ...withoutRuns } = live();

  it.each([
    ["live state not loaded", null, true, { kind: "hidden" }],
    ["an environment without runs support", withoutRuns, true, { kind: "hidden" }],
    ["no dispatch report yet", live(), true, { kind: "enabled" }],
    ["dp ok", live({ dispatch: readiness("ok") }), true, { kind: "enabled" }],
    [
      "dp missing",
      live({ dispatch: readiness("missing") }),
      true,
      { kind: "disabled", reason: "dp-missing" },
    ],
    [
      "dp incompatible",
      live({ dispatch: readiness("incompatible") }),
      true,
      { kind: "disabled", reason: "dp-incompatible" },
    ],
    [
      "dp failed",
      live({ dispatch: readiness("failed") }),
      true,
      { kind: "disabled", reason: "dp-failed" },
    ],
    [
      "dp missing while permission is still loading",
      live({ dispatch: readiness("missing") }),
      null,
      { kind: "disabled", reason: "dp-missing" },
    ],
    ["permission loading", live(), null, { kind: "disabled", reason: "permission-loading" }],
    ["permission denied", live(), false, { kind: "disabled", reason: "no-permission" }],
    ["permission granted", live(), true, { kind: "enabled" }],
    ["live state not loaded and permission denied", null, false, { kind: "hidden" }],
  ] as const)("%s", (_name, state, permission, expected) => {
    expect(initiativeDropAvailability(state, permission)).toStrictEqual(expected);
  });
});
