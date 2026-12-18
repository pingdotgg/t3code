import type { TaskAudience } from "@t3tools/tasks-contracts/v1";
import { mSource, msg, type M } from "gt-react";

import { toastManager } from "../../../../../apps/web/src/components/ui/toast.tsx";

/**
 * A task whose audience changed moves to the other side of Tasks: Me (the
 * planner) lists person tasks, Workers (the table) agent tasks. The toast says
 * where it went, and Open shows it there, so it never disappears silently.
 * Components pass their `useMessages()`; without it the text stays English.
 */
export function toastAudienceMoved(
  audience: TaskAudience,
  title: string,
  open: () => void,
  resolve: M = mSource,
) {
  const id = toastManager.add({
    type: "info",
    title:
      audience === "agent"
        ? resolve(msg("Handed to workers"))
        : resolve(msg("Taken back from workers")),
    description:
      audience === "agent"
        ? resolve(msg`"${{ title }}" is in Workers now.`)
        : resolve(msg`"${{ title }}" is in your planner now. Runs already started keep running.`),
    actionProps: {
      children: resolve(msg({ context: "button that opens the moved task" })`Open`),
      onClick: () => {
        toastManager.close(id);
        open();
      },
    },
  });
}
