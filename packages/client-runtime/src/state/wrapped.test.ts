import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { createWrappedViewAtom, type WrappedAtomOptions } from "./wrapped.ts";

const environmentId = EnvironmentId.make("machine");

const byModel: WrappedHistory = {
  threads: ["thread"],
  models: [],
  prompts: [{ t: 0, at: Date.parse("2026-10-05T12:00:00.000Z"), f: "muse" }],
  settled: [],
  turns: [],
  tasks: [],
};
const byProvider: WrappedHistory = { ...byModel, familyByProvider: 1 };

const session = AsyncResult.success({
  authenticated: true,
  permissions: ["diagnostics:read", "orchestration:read"],
});

function view(
  phase: EnvironmentPresentation["connection"]["phase"],
  result: AsyncResult.AsyncResult<WrappedHistory, unknown>,
  alwaysOn = true,
) {
  const presentation = {
    entry: { target: { label: "Machine" } },
    connection: { phase, error: null, traceId: null },
    serverConfig: { environment: { alwaysOn, platform: {} } },
    refusedRouteIds: [],
  } as unknown as EnvironmentPresentation;
  const options = {
    presentationsAtom: Atom.make(new Map([[environmentId, presentation]])),
    sessionStateAtom: () => Atom.make(session),
    server: { wrappedHistory: () => Atom.make(result) },
  } as unknown as WrappedAtomOptions;
  const registry = AtomRegistry.make();
  const { environments, report } = registry.get(createWrappedViewAtom(options)("UTC"));
  registry.dispose();
  return { status: environments[0]?.status, hasReport: report !== null };
}

const waiting = { waiting: true };
const failed = AsyncResult.failure<WrappedHistory, string>(Cause.fail("Timed out."), {
  previousSuccess: Option.some(AsyncResult.success<WrappedHistory, string>(byModel)),
});

describe("createWrappedViewAtom", () => {
  it.each([
    ["while its replacement is read", "connected", AsyncResult.success(byModel, waiting)],
    ["while its machine connects", "connecting", AsyncResult.success(byModel)],
  ] as const)("holds back a saved year sorted by model %s", (_, phase, result) => {
    expect(view(phase, result)).toEqual({ status: "loading", hasReport: false });
  });

  it.each([
    ["sorted by model, offline", "offline", AsyncResult.success(byModel)],
    ["sorted by model, when reading it again failed", "connected", failed],
    ["sorted by provider, at once", "connected", AsyncResult.success(byProvider, waiting)],
  ] as const)("shows a saved year %s", (_, phase, result) => {
    expect(view(phase, result)).toEqual({ status: "ready", hasReport: true });
  });

  it("does not wait for a machine that is often off to connect", () => {
    expect(view("connecting", AsyncResult.success(byModel), false)).toEqual({
      status: "ready",
      hasReport: true,
    });
  });
});
