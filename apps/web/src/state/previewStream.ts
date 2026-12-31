import { useAtomValue } from "@effect/atom-react";
import {
  DESKTOP_STREAM_BASE_PATH,
  PREVIEW_STREAM_BASE_PATH,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const ACCESS_RETRY_INTERVAL_MS = 10_000;

const streamAccessAtoms = (hubBasePath: string) => {
  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    connectionAtomRuntime
      .atom((get) => {
        const prepared = Option.getOrNull(
          get(environmentSession.preparedConnectionValueAtom(environmentId)),
        );
        if (prepared === null) return Effect.never;
        return resolveDeviceHubAccess({ prepared, hubBasePath });
      })
      .pipe(
        Atom.setIdleTTL(60_000),
        Atom.withLabel(`stream-access:${hubBasePath}:${environmentId}`),
      ),
  );
  // Only a surface the user is looking at retries a failed lookup; one-shot readers such as
  // picture-in-picture see the failure at once.
  const retryingAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const access = accessAtom(environmentId);
      const result = get(access);
      if (AsyncResult.isFailure(result)) {
        const timer = setTimeout(() => get.refresh(access), ACCESS_RETRY_INTERVAL_MS);
        get.addFinalizer(() => clearTimeout(timer));
      }
      return result;
    }),
  );
  return { accessAtom, retryingAtom };
};

const browserAccess = streamAccessAtoms(PREVIEW_STREAM_BASE_PATH);
const desktopAccess = streamAccessAtoms(DESKTOP_STREAM_BASE_PATH);
const previewStreamAccessAtom = browserAccess.accessAtom;

export function usePreviewStreamAccess(
  environmentId: EnvironmentId,
  options?: { readonly retry: boolean; readonly desktop?: boolean },
): DeviceHubAccess | null {
  const atoms = options?.desktop ? desktopAccess : browserAccess;
  const result = useAtomValue(
    options?.retry ? atoms.retryingAtom(environmentId) : atoms.accessAtom(environmentId),
  );
  return AsyncResult.isSuccess(result) ? result.value : null;
}

export function refreshPreviewStreamAccess(environmentId: EnvironmentId, desktop = false): void {
  appAtomRegistry.refresh((desktop ? desktopAccess : browserAccess).accessAtom(environmentId));
}

export function readPreviewStreamAccess(
  environmentId: EnvironmentId,
  refresh: boolean,
): Promise<DeviceHubAccess | null> {
  const atom = previewStreamAccessAtom(environmentId);
  if (refresh) appAtomRegistry.refresh(atom);
  return Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }).pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => null),
    ),
  );
}
