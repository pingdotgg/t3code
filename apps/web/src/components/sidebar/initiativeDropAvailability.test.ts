import {
  type AuthSessionState,
  EnvironmentId,
  type PluginDispatchReadiness,
  type PluginLiveState,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import { readInitiativeDropAvailability } from "./initiativeDropAvailability";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, unknown>;

const fixtures = vi.hoisted(() => ({
  sessions: new Map<string, unknown>(),
  permissions: new Map<string, unknown>(),
  live: new Map<string, unknown>(),
}));

vi.mock("~/state/session", () => ({
  environmentSession: { sessionStateAtom: (id: string) => fixtures.sessions.get(id) },
}));
vi.mock("~/rpc/runs", () => ({
  runsAtoms: { dropInitiative: { permissionAtom: (id: string) => fixtures.permissions.get(id) } },
}));
vi.mock("../../pluginCards/live/liveAtoms", () => ({
  readEnvironmentRuns: (id: string) => ({ live: fixtures.live.get(id) ?? null }),
  useEnvironmentRuns: (id: string) => ({ live: fixtures.live.get(id) ?? null }),
}));

const loading: SessionResult = AsyncResult.initial(true);
const signedIn: SessionResult = AsyncResult.success({} as AuthSessionState);
const sessionFailed: SessionResult = AsyncResult.failure(Cause.fail("offline"));

function readiness(dp: PluginDispatchReadiness["dp"]["status"]): PluginDispatchReadiness {
  return {
    checkedAt: "2026-11-21T09:00:00Z",
    dp: { status: dp, path: null, version: null, minimumVersion: "1.0.0", detail: null },
    tmux: { available: true, version: null, reason: null },
    claude: { found: true, version: null },
    messaging: { usable: true, reason: null },
    steering: { available: true, reason: null },
  };
}

function live(overrides: Partial<PluginLiveState> = {}): PluginLiveState {
  return {
    asOf: "2026-11-21T09:00:00Z",
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
    runs: [],
    dispatch: readiness("ok"),
    ...overrides,
  };
}

function withoutRuns({ runs: _runs, ...state }: PluginLiveState): PluginLiveState {
  return state;
}

let nextEnvironment = 0;
function environment(input: {
  readonly session: SessionResult;
  readonly permission: boolean;
  readonly live: PluginLiveState | null;
}) {
  // The wrapper's atom family caches per environment, so each case gets its own.
  const environmentId = EnvironmentId.make(`environment-${nextEnvironment++}`);
  const session = Atom.make(input.session);
  const permission = Atom.make(input.permission);
  fixtures.sessions.set(environmentId, session);
  fixtures.permissions.set(environmentId, permission);
  fixtures.live.set(environmentId, input.live);
  return { environmentId, session, permission };
}

describe("readInitiativeDropAvailability", () => {
  it.each([
    {
      name: "a session still loading reads as loading, not as denied",
      session: loading,
      permission: false,
      live: live(),
      expected: { kind: "disabled", reason: "permission-loading" },
    },
    {
      name: "a loaded session that grants the drop",
      session: signedIn,
      permission: true,
      live: live(),
      expected: { kind: "enabled" },
    },
    {
      name: "a loaded session without the grant",
      session: signedIn,
      permission: false,
      live: live(),
      expected: { kind: "disabled", reason: "no-permission" },
    },
    {
      name: "a failed session is not loading",
      session: sessionFailed,
      permission: false,
      live: live(),
      expected: { kind: "disabled", reason: "no-permission" },
    },
    {
      name: "live state not loaded yet",
      session: loading,
      permission: false,
      live: null,
      expected: { kind: "hidden" },
    },
    {
      name: "an environment that does not report runs",
      session: signedIn,
      permission: true,
      live: withoutRuns(live()),
      expected: { kind: "hidden" },
    },
    {
      name: "dispatch missing on the environment",
      session: signedIn,
      permission: true,
      live: live({ dispatch: readiness("missing") }),
      expected: { kind: "disabled", reason: "dp-missing" },
    },
  ] as const)("$name", ({ session, permission, live: state, expected }) => {
    const { environmentId } = environment({ session, permission, live: state });
    expect(readInitiativeDropAvailability(environmentId)).toEqual(expected);
  });

  it("enables the drop once the session arrives", () => {
    const { environmentId, session, permission } = environment({
      session: loading,
      permission: false,
      live: live(),
    });
    expect(readInitiativeDropAvailability(environmentId)).toEqual({
      kind: "disabled",
      reason: "permission-loading",
    });
    appAtomRegistry.set(session, signedIn);
    appAtomRegistry.set(permission, true);
    expect(readInitiativeDropAvailability(environmentId)).toEqual({ kind: "enabled" });
  });
});
