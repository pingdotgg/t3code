import { AuthSettingsWriteScope } from "@t3tools/contracts";
import {
  hiddenThreadTagsUnion,
  hidesTaggedThreads,
  normalizeHiddenThreadTags,
  planHiddenThreadTagWrites,
} from "@t3tools/client-runtime/state/hidden-thread-tags";

import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { HomeListTagFilter } from "./home-list-filter-menu";

/**
 * The thread list's one-tap switch for the tag filter of every connected environment that has
 * hidden tags. Null while none has any, so the filter menu offers nothing it cannot change.
 */
export function useTagFilterShortcut(): HomeListTagFilter | null {
  const { environments } = useEnvironments();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "tag filter toggle",
    reportFailure: true,
  });
  const targets = environments.flatMap((environment) => {
    const settings = environment.serverConfig?.settings;
    return environment.connection.phase === "connected" &&
      settings !== undefined &&
      normalizeHiddenThreadTags(settings.hiddenThreadTags).length > 0
      ? [{ environmentId: environment.environmentId, settings }]
      : [];
  });
  if (targets.length === 0) return null;
  const hiding = targets.some((target) => hidesTaggedThreads(target.settings));
  return {
    hiding,
    tags: hiddenThreadTagsUnion(targets),
    onToggle: () => {
      const writable = targets.filter((target) =>
        readEnvironmentScope(target.environmentId, AuthSettingsWriteScope),
      );
      for (const write of planHiddenThreadTagWrites(writable, { type: "hide", hide: !hiding })) {
        void updateSettings({ environmentId: write.environmentId, input: { patch: write.patch } });
      }
    },
  };
}
