// oxlint-disable effecttsgo/node-builtin-import -- Watches a folder that fixtures and fake tools write to.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";

/** Waits until `condition` holds, checking it whenever something in `directory` changes. */
export const untilChanged = (directory: string, condition: () => boolean) =>
  Effect.suspend(() => {
    let watcher: NodeFS.FSWatcher | undefined;
    return Effect.callback<void>((resume) => {
      watcher = NodeFS.watch(directory, () => {
        if (condition()) resume(Effect.void);
      });
      if (condition()) resume(Effect.void);
    }).pipe(Effect.ensuring(Effect.sync(() => watcher?.close())));
  });
