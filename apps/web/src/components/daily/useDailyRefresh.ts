import { useNavigate } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { useState } from "react";

import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";

import { buildThreadRouteParams } from "../../threadRoutes";
import { writeHandoffToComposer } from "../pullRequest/usePullRequestActions";
import { toastManager } from "../ui/toast";
import { readWorkSignals } from "../workSignals/readWorkSignals";
import { buildDailyUpdatePrompt, localDateKey } from "./dailyPrompt.logic";

/** Today's "Daily update" thread, so a second refresh on the same day reuses it. */
const DailyThread = Schema.NullOr(
  Schema.Struct({ date: Schema.String, environmentId: Schema.String, threadId: Schema.String }),
);

/**
 * Refresh: puts a daily-update prompt, with the work signals, in today's "Daily update" thread,
 * or in a new one, and opens it. The user sends it; nothing runs or posts on its own.
 */
export function useDailyRefresh(project: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const newThread = useNewThreadHandler();
  const [stored, setStored] = useLocalStorage("t3.sidebar.daily.thread", null, DailyThread);
  const [busy, setBusy] = useState(false);

  const today = (date: string) => {
    if (stored === null || stored.date !== date) return null;
    const live = appAtomRegistry
      .get(environmentThreadShells.quietThreadShellsAtom)
      .some(
        (thread) =>
          thread.environmentId === stored.environmentId &&
          thread.id === stored.threadId &&
          thread.archivedAt === null &&
          thread.deletedAt === null,
      );
    return live
      ? scopeThreadRef(EnvironmentId.make(stored.environmentId), ThreadId.make(stored.threadId))
      : null;
  };

  const refresh = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const date = localDateKey(new Date());
      const prompt = buildDailyUpdatePrompt({ date, signalsJson: await readWorkSignals(project) });
      const existing = today(date);
      if (existing !== null) {
        writeHandoffToComposer(existing, { prompt });
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(existing),
        });
      } else {
        const opened = await newThread(
          scopeProjectRef(project.environmentId, project.projectId),
        ).catch(() => null);
        if (opened === null) {
          toastManager.add({
            type: "error",
            title: gt`Could not open a thread for the daily update`,
            description: gt`Try again from the project.`,
          });
          return;
        }
        writeHandoffToComposer(opened.draftId, { prompt });
        setStored({ date, environmentId: project.environmentId, threadId: opened.threadId });
      }
      toastManager.add({
        type: "success",
        title: gt`Daily update is ready to run`,
        description: gt`Send the message in the composer to run your daily-update skill. Nothing is posted anywhere.`,
      });
    } finally {
      setBusy(false);
    }
  };

  /** The latest daily thread, so the card can reread the saved update when its run ends. */
  return { refresh, busy, threadId: stored?.threadId ?? null };
}
