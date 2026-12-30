import { msg, plural, part } from "gt-react";

import type { MessageResolver } from "../i18n/messages";
import { getFormattingLocale } from "../i18n/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryServerLegacyThreadMigrationAtom } from "../state/server";
import { toastManager } from "./ui/toast";

type MigrationToastId = ReturnType<typeof toastManager.add>;

/** A loading toast for as long as the primary server reports a legacy thread migration running. */
export function startLegacyThreadMigrationToast(m: MessageResolver): () => void {
  let toastId: MigrationToastId | null = null;

  const unsubscribe = appAtomRegistry.subscribe(
    primaryServerLegacyThreadMigrationAtom,
    (migration) => {
      if (migration?.status === "running") {
        if (toastId !== null) return;
        toastId = toastManager.add({
          type: "loading",
          title: m(msg("Restoring your threads…")),
          description: m(
            msg`${plural(
              { count: migration.totalThreadCount },
              {
                one: part`Migrating ${{ total: migration.totalThreadCount.toLocaleString(getFormattingLocale()) }} thread from the previous version. You can keep working while this finishes.`,
                other: part`Migrating ${{ total: migration.totalThreadCount.toLocaleString(getFormattingLocale()) }} threads from the previous version. You can keep working while this finishes.`,
              },
            )}`,
          ),
          timeout: 0,
        });
        return;
      }

      if (toastId !== null) {
        toastManager.close(toastId);
        toastId = null;
      }
    },
    { immediate: true },
  );

  return () => {
    unsubscribe();
    if (toastId !== null) toastManager.close(toastId);
  };
}
