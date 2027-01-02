import { AuthOrchestrationOperateScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  createThreadRowPermissionsAtom,
  DEFAULT_THREAD_ROW_PERMISSIONS,
} from "./thread-row-permissions";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");

function sessionState(scopes: ReadonlyArray<string>): AuthSessionState {
  return {
    authenticated: true,
    sessionId: "session-1",
    role: "client",
    scopes: [...scopes],
  } as unknown as AuthSessionState;
}

function serverConfig(options: {
  readonly guestSharingEnabled?: boolean;
  readonly captainAvatars?: boolean;
}): ServerConfig {
  return {
    environment: {
      capabilities: {
        peerLinks: true,
        captainAvatars: options.captainAvatars,
      },
    },
    settings: {
      guestSharingEnabled: options.guestSharingEnabled ?? false,
    },
  } as unknown as ServerConfig;
}

describe("createThreadRowPermissionsAtom", () => {
  it("derives operate, triage, guest-share, and move permissions with structural stability", () => {
    const registry = AtomRegistry.make();
    const environmentIds = Atom.make<ReadonlyArray<EnvironmentId>>([ENV_A, ENV_B]);
    const configs = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(new Map());
    const sessionA = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
      AsyncResult.initial(),
    );
    const sessionB = Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(
      AsyncResult.initial(),
    );
    const guestShareA = Atom.make(false);
    const guestShareB = Atom.make(false);
    const moveA = Atom.make(false);
    const moveB = Atom.make(false);

    const permissionsAtom = createThreadRowPermissionsAtom({
      launchFreshAtom: Atom.make(true),
      environmentIdsAtom: environmentIds,
      configsAtom: configs,
      sessionStateAtom: (id) => (id === ENV_A ? sessionA : sessionB),
      guestSharePermissionAtom: (id) => (id === ENV_A ? guestShareA : guestShareB),
      moveThreadPermissionAtom: (id) => (id === ENV_A ? moveA : moveB),
    });

    const initial = registry.get(permissionsAtom);
    expect(initial.get(ENV_A)).toEqual(DEFAULT_THREAD_ROW_PERMISSIONS);
    expect(initial.get(ENV_B)).toEqual(DEFAULT_THREAD_ROW_PERMISSIONS);

    // Re-emitting an equivalent config keeps the exact Map reference.
    registry.set(configs, new Map([[ENV_A, serverConfig({})]]));
    expect(registry.get(permissionsAtom)).toBe(initial);

    // Granting operate + guest share on ENV_A updates ENV_A while preserving ENV_B's entry reference.
    const previousB = initial.get(ENV_B);
    registry.set(sessionA, AsyncResult.success(sessionState([AuthOrchestrationOperateScope])));
    registry.set(guestShareA, true);
    registry.set(configs, new Map([[ENV_A, serverConfig({ guestSharingEnabled: true })]]));
    registry.set(moveA, true);

    const granted = registry.get(permissionsAtom);
    expect(granted).not.toBe(initial);
    expect(granted.get(ENV_A)).toEqual({
      canOperateThread: true,
      triageOnly: false,
      canShareWithGuest: true,
      canMoveThreads: true,
      canGroupThreads: false,
      captainsEnabled: false,
      canEditCaptainAvatar: false,
    });
    expect(granted.get(ENV_B)).toBe(previousB);

    // Denying operate on ENV_B clears triageOnly (host answered without the scope).
    registry.set(sessionB, AsyncResult.success(sessionState([])));
    const deniedB = registry.get(permissionsAtom);
    expect(deniedB.get(ENV_B)).toEqual({
      canOperateThread: false,
      triageOnly: false,
      canShareWithGuest: false,
      canMoveThreads: false,
      canGroupThreads: false,
      captainsEnabled: false,
      canEditCaptainAvatar: false,
    });
    expect(deniedB.get(ENV_A)).toBe(granted.get(ENV_A));

    registry.set(
      configs,
      new Map([
        [ENV_A, serverConfig({ guestSharingEnabled: true, captainAvatars: true })],
        [ENV_B, serverConfig({ captainAvatars: true })],
      ]),
    );
    expect(registry.get(permissionsAtom).get(ENV_A)?.canEditCaptainAvatar).toBe(true);
    expect(registry.get(permissionsAtom).get(ENV_B)?.canEditCaptainAvatar).toBe(false);
  });

  it("asks for no session until the launch is fresh, then follows each of them", () => {
    const registry = AtomRegistry.make();
    const launchFreshAtom = Atom.make(false);
    const reads = new Set<string>();
    const reading = <A>(name: string, value: A) =>
      Atom.family((id: EnvironmentId) =>
        Atom.make(() => {
          reads.add(`${name}:${id}`);
          return value;
        }),
      );
    const permissionsAtom = createThreadRowPermissionsAtom({
      launchFreshAtom,
      environmentIdsAtom: Atom.make([ENV_A, ENV_B]),
      configsAtom: Atom.make(new Map([[ENV_A, serverConfig({ guestSharingEnabled: true })]])),
      sessionStateAtom: reading(
        "session",
        AsyncResult.success(sessionState([AuthOrchestrationOperateScope])),
      ),
      guestSharePermissionAtom: reading("share", true),
      moveThreadPermissionAtom: reading("move", true),
    });
    const unmount = registry.mount(permissionsAtom);

    expect([...registry.get(permissionsAtom).values()]).toEqual([
      DEFAULT_THREAD_ROW_PERMISSIONS,
      DEFAULT_THREAD_ROW_PERMISSIONS,
    ]);
    expect(reads.size).toBe(0);

    registry.set(launchFreshAtom, true);
    expect(registry.get(permissionsAtom).get(ENV_A)).toMatchObject({
      canOperateThread: true,
      triageOnly: false,
      canShareWithGuest: true,
      canMoveThreads: true,
    });
    expect(reads.size).toBe(6);
    unmount();
  });
});
