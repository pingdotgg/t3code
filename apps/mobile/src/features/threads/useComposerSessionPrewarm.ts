import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createAtomComposerSessionPrewarmScheduler,
  type ComposerSessionPrewarmScheduler,
} from "@t3tools/client-runtime/state/composer-session-prewarm";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { useContext, useEffect, useState } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";

export function useComposerSessionPrewarm(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly latestRunId: RunId | null;
  readonly eligible: boolean;
}): Pick<ComposerSessionPrewarmScheduler, "onTypingChange" | "cancel"> {
  const { environmentId, threadId, latestRunId, eligible } = input;
  const registry = useContext(RegistryContext);
  const permitted = useAtomValue(
    orchestrationEnvironment.prewarmThread.permissionAtom(environmentId),
  );
  const [scheduler] = useState(() =>
    createAtomComposerSessionPrewarmScheduler({
      registry,
      command: orchestrationEnvironment.prewarmThread,
    }),
  );
  const enabled = eligible && permitted;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes pre-warm scheduler eligibility with thread lifecycle
  useEffect(() => {
    scheduler.sync({ environmentId, threadId, latestRunId, eligible: enabled });
  }, [scheduler, environmentId, threadId, latestRunId, enabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels pending pre-warm timers on unmount
  useEffect(() => () => scheduler.dispose(), [scheduler]);

  return {
    onTypingChange: (text: string) =>
      scheduler.onTypingChange(text, { environmentId, threadId, latestRunId, eligible: enabled }),
    cancel: () => scheduler.cancel(),
  };
}
