import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { ServerConfigProjection } from "./serverConfigProjection.ts";

export interface RejectedSettingsFile {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly path: string;
  readonly reason: string;
}

const NO_FILES: ReadonlyArray<RejectedSettingsFile> = [];

/** Settings files that a connected server could not use, so it runs on defaults. */
export function createRejectedSettingsFilesAtom(input: {
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly configProjection: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {};
  }) => Atom.Atom<AsyncResult.AsyncResult<ServerConfigProjection, unknown>>;
}) {
  return Atom.make((get): ReadonlyArray<RejectedSettingsFile> => {
    const files: Array<RejectedSettingsFile> = [];
    for (const [environmentId, { entry }] of get(input.presentationsAtom)) {
      if (!entry.enabled) continue;
      const projection = AsyncResult.getOrElse(
        get(input.configProjection({ environmentId, input: {} })),
        () => null,
      );
      // A cached config can carry a problem the user fixed while the app was closed.
      if (projection?.source !== "live") continue;
      for (const issue of projection.config.issues) {
        if (issue.kind !== "settings.rejected-file") continue;
        files.push({
          environmentId,
          label: entry.target.label,
          path: issue.path,
          reason: issue.message,
        });
      }
    }
    return files.length === 0 ? NO_FILES : files;
  }).pipe(Atom.withLabel("rejected-settings-files"));
}

export function rejectedSettingsFileNotice({ label, path, reason }: RejectedSettingsFile) {
  return {
    title: msg`${{ label }} is using default settings`,
    description: msg`T3 Code cannot use ${{ path }} and cannot save changes until this file is fixed. ${{ reason }}`,
  };
}

/**
 * Shows each problem once, not again on every reconnect. `show` returns a function that withdraws
 * the notice, called when the file is fixed, the problem changes or the environment goes away.
 */
export function watchRejectedSettingsFiles(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly filesAtom: Atom.Atom<ReadonlyArray<RejectedSettingsFile>>;
  readonly show: (file: RejectedSettingsFile) => () => void;
}): () => void {
  const shown = new Map<string, () => void>();
  const unsubscribe = input.registry.subscribe(
    input.filesAtom,
    (files) => {
      const current = new Map(
        files.map((file) => [JSON.stringify([file.environmentId, file.path, file.reason]), file]),
      );
      for (const [key, withdraw] of shown) {
        if (current.has(key)) continue;
        shown.delete(key);
        withdraw();
      }
      for (const [key, file] of current) {
        if (!shown.has(key)) shown.set(key, input.show(file));
      }
    },
    { immediate: true },
  );
  return () => {
    unsubscribe();
    for (const withdraw of shown.values()) withdraw();
    shown.clear();
  };
}

/** For native alerts, where a second one replaces or covers the first: each waits for the last. */
export function showRejectedSettingsFilesInTurn(
  present: (file: RejectedSettingsFile) => Promise<unknown>,
): (file: RejectedSettingsFile) => () => void {
  let last: Promise<unknown> = Promise.resolve();
  return (file) => {
    let withdrawn = false;
    last = last.then(() => (withdrawn ? undefined : present(file))).catch(() => undefined);
    return () => {
      withdrawn = true;
    };
  };
}
