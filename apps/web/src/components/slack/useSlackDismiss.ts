import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SlackRow } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { slackEnvironment } from "~/state/slack";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../ui/toast";

/** The row leaves and returns through the server's Activity stream, never optimistically. */
export function useSlackDismiss(environmentId: EnvironmentId) {
  const gt = useGT();
  const allowed = useAtomValue(slackEnvironment.dismiss.permissionAtom(environmentId));
  const runDismiss = useAtomCommand(slackEnvironment.dismiss);
  const runUndismiss = useAtomCommand(slackEnvironment.undismiss);

  const dismissRow = async (row: SlackRow) => {
    const input = { key: row.key };
    const result = await runDismiss({ environmentId, input });
    if (result._tag !== "Success") return;
    const id = toastManager.add({
      title: gt("Dismissed"),
      data: { actionVariant: "outline" },
      actionProps: {
        children: gt("Undo"),
        onClick: () => {
          toastManager.close(id);
          void runUndismiss({ environmentId, input });
        },
      },
    });
  };

  return { allowed, dismiss: (row: SlackRow) => void dismissRow(row) };
}
