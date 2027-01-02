import { useAtomValue } from "@effect/atom-react";
import { createPreviewEnvironmentAtoms } from "@t3tools/client-runtime/state/preview";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

export const previewEnvironment = createPreviewEnvironmentAtoms(connectionAtomRuntime, {
  externalBrowsersEnabledAtom: serverEnvironment.externalBrowsersEnabledAtom,
});

const externalBrowsersOffAtom = Atom.make(false);

/** Whether Labs → Your own browsers is on for the environment. */
export function useExternalBrowsersEnabled(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? externalBrowsersOffAtom
      : serverEnvironment.externalBrowsersEnabledAtom(environmentId),
  );
}

const anyExternalBrowsersEnabledAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)].some(
    ([environmentId, { connection }]) =>
      connection.phase === "connected" &&
      get(serverEnvironment.externalBrowsersEnabledAtom(environmentId)),
  ),
);

/** Whether any connected environment has Labs → Your own browsers on. */
export function useAnyExternalBrowsersEnabled(): boolean {
  return useAtomValue(anyExternalBrowsersEnabledAtom);
}

/** The browsers paired with an environment that are connected now, and the threads using them. */
export function useExternalBrowserSnapshot(environmentId: EnvironmentId | null) {
  return useAtomValue(previewEnvironment.externalBrowserSnapshot(environmentId));
}

const externalBrowserSnapshotsAtom = environmentAtomList(
  "web-external-browser-snapshots",
  previewEnvironment.externalBrowserSnapshot,
);

/** Each environment's connected browsers, in the order of the ids. */
export function useExternalBrowserSnapshots(environmentIds: ReadonlyArray<EnvironmentId>) {
  return useAtomValue(externalBrowserSnapshotsAtom(environmentIdsKey(environmentIds)));
}
