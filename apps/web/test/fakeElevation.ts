// Elevation atoms whose commands answer from the test instead of an environment. Components run
// them through the app's own useAtomCommand; only the RPC behind each command is replaced.
import type { PendingElevationRequest } from "@t3tools/client-runtime/state/elevation";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { elevation, type ElevationAtoms } from "../src/state/elevation";

type CommandName = "install" | "enroll" | "revoke" | "respond";
type Run<Name extends CommandName> = ElevationAtoms[Name]["run"];
type Reply<Name extends CommandName> = (input: Parameters<Run<Name>>[1]) => ReturnType<Run<Name>>;

/** `replies.<command>` answers each call; every command is allowed on every environment. */
export function fakeElevationAtoms() {
  const allowed = Atom.make(true);
  const pending = Atom.make<readonly PendingElevationRequest[]>([]);
  const replies = {
    install: vi.fn<Reply<"install">>(() => Effect.never),
    enroll: vi.fn<Reply<"enroll">>(() => Effect.never),
    revoke: vi.fn<Reply<"revoke">>(() => Effect.never),
    respond: vi.fn<Reply<"respond">>(() => Effect.void),
  };
  const atoms: ElevationAtoms = {
    ...elevation,
    install: {
      ...elevation.install,
      permissionAtom: () => allowed,
      run: (_registry, input) => Effect.suspend(() => replies.install(input)),
    },
    enroll: {
      ...elevation.enroll,
      permissionAtom: () => allowed,
      run: (_registry, input) => Effect.suspend(() => replies.enroll(input)),
    },
    revoke: {
      ...elevation.revoke,
      permissionAtom: () => allowed,
      run: (_registry, input) => Effect.suspend(() => replies.revoke(input)),
    },
    respond: {
      ...elevation.respond,
      permissionAtom: () => allowed,
      run: (_registry, input) => Effect.suspend(() => replies.respond(input)),
    },
    pendingAcrossEnvironmentsAtom: pending,
  };
  return { atoms, replies, pending };
}

/** A command reply the test settles when it is ready. */
export function deferredReply<A>() {
  let resolve: (value: A) => void = () => {};
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { reply: Effect.promise(() => promise), resolve };
}
