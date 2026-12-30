import { runInPickedMode, type InPickedMode } from "@t3tools/client-runtime/state/picked-mode";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { scopedThreadKey } from "../lib/scopedEntities";
import { readThreadShell } from "./entities";
import { threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";
import { getComposerDraftSnapshot } from "./use-composer-drafts";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** Runs a command that starts or releases a message in the mode the thread's composer shows. */
export function useRunInPickedMode() {
  const setRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, {
    label: "save permission mode",
    reportFailure: false,
  });
  return ({ environmentId, threadId }: ThreadRef, run: Parameters<InPickedMode>[0]) =>
    runInPickedMode(
      {
        environmentId,
        threadId,
        savedMode: readThreadShell({ environmentId, threadId })?.runtimeMode,
        pickedMode: getComposerDraftSnapshot(scopedThreadKey(environmentId, threadId)).runtimeMode,
        setRuntimeMode,
      },
      run,
    );
}

/** `useRunInPickedMode` for one thread. */
export function useInPickedMode(target: ThreadRef): InPickedMode {
  const runInPickedMode = useRunInPickedMode();
  return (run) => runInPickedMode(target, run);
}
