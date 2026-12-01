import { type EnvironmentId, resolvePluginThreadDetail } from "@t3tools/contracts";

import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import { usePluginPreferences } from "./usePluginPreference";

export function PluginThreadDetails({
  environmentId,
  context,
}: {
  environmentId: EnvironmentId;
  context: Parameters<typeof resolvePluginThreadDetail>[1];
}) {
  const contributions = usePluginPreferences(environmentId, "threadDetails");
  return contributions
    .flatMap(({ manifest, value }) =>
      value.flatMap((entry) => {
        const value = resolvePluginThreadDetail(entry, context);
        return value === undefined ? [] : [{ manifest, entry, value }];
      }),
    )
    .sort((a, b) => (a.entry.order ?? 0) - (b.entry.order ?? 0))
    .map(({ manifest, entry, value }) => (
      <div key={`${manifest.id}:${entry.id}`} data-thread-details-block="">
        <ThreadDetailsSection title={entry.label} collapseKey={`plugin:${manifest.id}:${entry.id}`}>
          <p className="break-all px-3 py-1 text-caption text-muted-foreground">{value}</p>
        </ThreadDetailsSection>
      </div>
    ));
}
