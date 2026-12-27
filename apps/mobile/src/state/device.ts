import { createDeviceEnvironmentAtoms } from "@t3tools/client-runtime/state/device";
import {
  type DeviceHubAccess,
  readDeviceHubAccess,
  resolveDeviceHubAccess,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironmentQuery } from "./query";
import { environmentSession, usePreparedConnection } from "./session";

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
  });
});

const noDevicePreviewsAtom = Atom.make(0);

/** How many device previews belong to the thread. */
export function useThreadDevicePreviewCount(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly enabled: boolean;
}) {
  return useAtomValue(
    input.enabled
      ? threadDevicePreviewCountAtom(JSON.stringify([input.environmentId, input.threadId]))
      : noDevicePreviewsAtom,
  );
}

const createDeviceHubAccessAtom = (environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      return prepared === null
        ? Effect.never
        : resolveDeviceHubAccess({ prepared, hubBasePath: "/api/device-hub" });
    })
    .pipe(Atom.withLabel(`mobile-device-hub-access:${environmentId}`));

// Hub tickets are single use, so each viewer resolves its own access: a new
// viewer (a reload, a device switch, a return to the screen) never reuses a
// ticket an earlier connection already spent.
const deviceHubAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((_viewer: string) => createDeviceHubAccessAtom(environmentId)),
);

/** Gets new access for a running stream, whose viewer keeps the access it opened with. */
export function mintDeviceHubAccess(
  environmentId: EnvironmentId,
  hostId: string,
): Promise<DeviceHubAccess | null> {
  return readDeviceHubAccess(appAtomRegistry, createDeviceHubAccessAtom(environmentId), hostId);
}

export function useDeviceHubAccess(environmentId: EnvironmentId, hostId: string, viewer: string) {
  const prepared = usePreparedConnection(environmentId);
  const query = useEnvironmentQuery(deviceHubAccessAtom(environmentId)(viewer));
  const access =
    query.data && query.error === null && Option.isSome(prepared)
      ? { ...query.data, query: { ...query.data.query, hostId } }
      : null;
  return { access, error: query.error, refresh: query.refresh };
}
