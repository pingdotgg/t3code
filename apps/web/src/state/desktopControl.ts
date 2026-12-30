import { useAtomValue } from "@effect/atom-react";
import { createClickFinderStatusQuery } from "@t3tools/client-runtime/state/click-finder-status";
import { createTandemBoardAtoms } from "@t3tools/client-runtime/tandem-board";
import { hasTandemPill } from "@t3tools/client-runtime/tandem-settings";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { connectionAtomRuntime } from "../connection/runtime";
import { usePrimaryEnvironmentId } from "./environments";
import { primaryServerConfigAtom } from "./server";
import { useAtomCommand } from "./use-atom-command";

const desktopOpenLauncher = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:open-launcher",
  tag: WS_METHODS.desktopOpenLauncher,
});

export const clickFinderStatus = createClickFinderStatusQuery(connectionAtomRuntime);

const desktopUseThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:use-thread",
  tag: WS_METHODS.desktopUseThread,
});

export const tandemBoard = createTandemBoardAtoms(connectionAtomRuntime);

export const desktopTandemTasksList = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-tasks-list",
  tag: WS_METHODS.desktopTandemTasksList,
});

export const desktopTandemTasksUpdate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-tasks-update",
  tag: WS_METHODS.desktopTandemTasksUpdate,
});

/** Which voices TruSphere lets this environment's signed-in user pick. */
export const desktopTandemVoiceAvailability = createEnvironmentRpcQueryAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:desktop:tandem-voice-availability",
    tag: WS_METHODS.desktopTandemVoiceAvailability,
    staleTimeMs: 30_000,
  },
);

/** Tandem's reply voice and Kokoro's install state on one environment. */
export const desktopTandemVoiceState = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-voice-state",
  tag: WS_METHODS.desktopTandemVoiceState,
  staleTimeMs: 0,
});

export const desktopTandemVoicePreview = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:desktop:tandem-voice-preview",
  tag: WS_METHODS.desktopTandemVoicePreview,
});

/** Opens desktop control's pill; null unless its server is a Mac with desktop control. */
export function useDesktopLauncher(): (() => void) | null {
  const environmentId = usePrimaryEnvironmentId();
  const config = useAtomValue(primaryServerConfigAtom);
  const open = useAtomCommand(desktopOpenLauncher);
  if (
    environmentId === null ||
    config?.featureFlags?.desktopControl !== true ||
    !hasTandemPill(config)
  ) {
    return null;
  }
  return () => void open({ environmentId, input: {} });
}

/** Makes a thread the one the Tandem pill talks to; null unless it is on this Mac's own server. */
export function useTandemThread(thread: ScopedThreadRef | null): (() => void) | null {
  const environmentId = usePrimaryEnvironmentId();
  const config = useAtomValue(primaryServerConfigAtom);
  const use = useAtomCommand(desktopUseThread);
  if (
    environmentId === null ||
    thread?.environmentId !== environmentId ||
    config?.featureFlags?.desktopControl !== true ||
    !hasTandemPill(config)
  ) {
    return null;
  }
  return () => void use({ environmentId, input: { threadId: thread.threadId } });
}
