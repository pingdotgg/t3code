import { useAtomValue } from "@effect/atom-react";
import {
  type DeviceHubAccess,
  resolveDeviceHubAccess,
  withDeviceHubQuery,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { getDocumentActivity, subscribeDocumentActivity } from "../lib/documentActivity";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "./session";

const SURFACE_MEDIA_BASE_PATH = "/api/surface-media";
const ACCESS_RETRY_INTERVAL_MS = 10_000;
const MAX_AUTH_REFRESH_RETRIES = 3;
const AUTH_REFRESH_BASE_MS = 2_000;

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    subscribeDocumentActivity,
    () => getDocumentActivity().visible,
    () => true,
  );
}

export function drawSurfaceFrameToCanvas(
  canvas: HTMLCanvasElement | null,
  ctxRef: { current: CanvasRenderingContext2D | null },
  frame: ImageBitmap,
): boolean {
  try {
    if (!canvas) return false;
    const width = frame.width;
    const height = frame.height;
    if (width <= 0 || height <= 0) return false;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    let ctx = ctxRef.current;
    if (ctx === null || ctx.canvas !== canvas) {
      ctx = canvas.getContext("2d", { alpha: false });
      ctxRef.current = ctx;
    }
    ctx?.drawImage(frame, 0, 0, width, height);
    return true;
  } finally {
    frame.close();
  }
}

export interface SurfaceAuthRetryState {
  key: string;
  count: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export function createSurfaceAuthRetryState(): SurfaceAuthRetryState {
  return { key: "", count: 0, timer: null };
}

export function scheduleSurfaceAuthRefresh(
  state: SurfaceAuthRetryState,
  environmentId: EnvironmentId,
): void {
  if (state.count >= MAX_AUTH_REFRESH_RETRIES || state.timer !== null) return;
  const delay = AUTH_REFRESH_BASE_MS * 2 ** state.count;
  state.count += 1;
  state.timer = setTimeout(() => {
    state.timer = null;
    refreshSurfaceMediaAccess(environmentId);
  }, delay);
}

export function clearSurfaceAuthRetryTimer(state: SurfaceAuthRetryState): void {
  if (state.timer !== null) {
    clearTimeout(state.timer);
    state.timer = null;
  }
}

const surfaceMediaAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom((get) => {
      const prepared = Option.getOrNull(
        get(environmentSession.preparedConnectionValueAtom(environmentId)),
      );
      if (prepared === null) return Effect.never;
      return resolveDeviceHubAccess({ prepared, hubBasePath: SURFACE_MEDIA_BASE_PATH });
    })
    .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`surface-media-access:${environmentId}`)),
);

const retryingSurfaceMediaAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const access = surfaceMediaAccessAtom(environmentId);
    const result = get(access);
    if (AsyncResult.isFailure(result)) {
      const timer = setTimeout(() => get.refresh(access), ACCESS_RETRY_INTERVAL_MS);
      get.addFinalizer(() => clearTimeout(timer));
    }
    return result;
  }),
);

export function useSurfaceMediaAccess(
  environmentId: EnvironmentId,
  options?: { readonly retry?: boolean },
): DeviceHubAccess | null {
  const result = useAtomValue(
    options?.retry
      ? retryingSurfaceMediaAccessAtom(environmentId)
      : surfaceMediaAccessAtom(environmentId),
  );
  return AsyncResult.isSuccess(result) ? result.value : null;
}

function refreshSurfaceMediaAccess(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(surfaceMediaAccessAtom(environmentId));
}

export function buildSurfaceMediaStreamUrl(access: DeviceHubAccess, streamId: string): string {
  const base = withDeviceHubQuery(`${access.httpBase}/stream`, access);
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}streamId=${encodeURIComponent(streamId)}`;
}

export function buildSurfaceMediaInputUrl(access: DeviceHubAccess, streamId: string): string {
  const base = withDeviceHubQuery(`${access.wsBase}/input`, access);
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}streamId=${encodeURIComponent(streamId)}`;
}
