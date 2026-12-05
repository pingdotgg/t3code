import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { createDeviceEnvironmentAtoms } from "@t3tools/client-runtime/state/device";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useMessages } from "../i18n/messages.ts";
import { environmentSession } from "./server.ts";

export const deviceEnvironment = createDeviceEnvironmentAtoms(connectionAtomRuntime);

// A number, so a device state read that leaves the thread's previews as they were re-renders nothing.
const threadDevicePreviewCountAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
  return Atom.make((get) => {
    const state = AsyncResult.getOrElse(
      get(deviceEnvironment.state({ environmentId, input: {} })),
      () => null,
    );
    return (state?.sessions ?? []).filter((session) => session.threadId === threadId).length;
  }).pipe(Atom.withLabel(`nitro-thread-device-count:${key}`));
});

/** How many device previews belong to the thread. */
export function useThreadDevicePreviewCount(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): number {
  return useAtomValue(threadDevicePreviewCountAtom(JSON.stringify([environmentId, threadId])));
}

// Hub tickets are single use, so each viewer resolves its own access: a new viewer
// (a reload, a device switch, a return to the screen) never reuses a spent ticket.
const deviceHubAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((_viewer: string) =>
    connectionAtomRuntime
      .atom((get) => {
        const prepared = Option.getOrNull(
          get(environmentSession.preparedConnectionValueAtom(environmentId)),
        );
        return prepared === null
          ? Effect.never
          : resolveDeviceHubAccess({ prepared, hubBasePath: "/api/device-hub" });
      })
      .pipe(Atom.withLabel(`nitro-device-hub-access:${environmentId}`)),
  ),
);

export function useDeviceHubAccess(environmentId: EnvironmentId, hostId: string, viewer: string) {
  const m = useMessages();
  const prepared = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const atom = deviceHubAccessAtom(environmentId)(viewer);
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const failure = result._tag === "Failure" ? Cause.squash(result.cause) : null;
  const error =
    failure === null
      ? null
      : failure instanceof Error
        ? (errorDisplayMessage(failure, m) ?? failure.message)
        : String(failure);
  const data = AsyncResult.getOrElse(result, () => null);
  const access =
    data !== null && error === null && Option.isSome(prepared)
      ? { ...data, query: { ...data.query, hostId } }
      : null;
  return { access, error, refresh };
}
