import type { EnvironmentId, PluginRecord } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const PROVIDER_LABEL = { claude: "Claude", codex: "Codex" } as const;

/** One row per plugin name, with each agent's copy of it. */
function groupPluginsByName(
  records: ReadonlyArray<PluginRecord>,
): ReadonlyArray<{ readonly name: string; readonly copies: ReadonlyArray<PluginRecord> }> {
  const byName = new Map<string, PluginRecord[]>();
  for (const record of records)
    byName.set(record.name, [...(byName.get(record.name) ?? []), record]);
  return [...byName]
    .map(([name, copies]) => ({ name, copies }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

/** Settings → Tools: the plugins Claude and Codex have installed, and one update for both. */
export function PluginsSettingsSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(serverEnvironment.pluginsList({ environmentId, input: {} }), m);
  const canUpdate = useAtomValue(serverEnvironment.pluginUpdate.permissionAtom(environmentId));
  const updatePlugin = useAtomCommand(serverEnvironment.pluginUpdate, { reportFailure: false });
  const [updating, setUpdating] = useState<string | null>(null);
  const [updated, setUpdated] = useState<ReadonlyMap<string, ReadonlyArray<PluginRecord>>>(
    new Map(),
  );

  const update = async (name: string) => {
    setUpdating(name);
    const result = await updatePlugin({ environmentId, input: { name } });
    setUpdating(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't update ${{ plugin: name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    setUpdated((current) =>
      new Map(current).set(
        name,
        result.value.filter((record) => record.name === name),
      ),
    );
    query.refresh();
  };

  const rows = query.data === null ? null : groupPluginsByName(query.data);
  return (
    <SettingsSection
      id="skills-plugins"
      title={gt`Skills & plugins`}
      description={
        <T>
          Plugins your agents installed. Switch one off for a single thread from the chips under the
          composer.
        </T>
      }
    >
      {rows === null ? (
        query.error === null ? (
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                <Spinner size="sm" tone="muted" />
                <T>Reading your agents' plugins…</T>
              </span>
            }
            role="status"
            aria-busy="true"
          />
        ) : (
          <SettingsRow
            title={<T>Couldn't read your agents' plugins</T>}
            description={<span role="alert">{query.error}</span>}
            control={
              <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                <T>Try again</T>
              </Button>
            }
          />
        )
      ) : rows.length === 0 ? (
        <SettingsRow title={<T>No plugins installed</T>} />
      ) : (
        rows.map(({ name, copies }) => {
          const after = updated.get(name);
          return (
            <SettingsRow
              key={name}
              title={name}
              description={
                <span className="flex flex-col gap-0.5">
                  {copies.map((copy) => {
                    const provider = PROVIDER_LABEL[copy.provider];
                    const version = copy.version ?? gt`unknown version`;
                    const now = after?.find((record) => record.id === copy.id)?.version;
                    return (
                      <span key={copy.id}>
                        {provider} {version}
                        {copy.enabled ? "" : ` · ${gt`off`}`}
                        {copy.hasHooks ? ` · ${gt`mode`}` : ""}
                        {copy.provider === "codex"
                          ? ` · ${gt`per-thread switch not supported`}`
                          : ""}
                        {now === undefined
                          ? ""
                          : copy.provider === "claude"
                            ? ` · ${gt`now ${{ version: now ?? "?" }}, restart the agent to apply`}`
                            : ` · ${gt`now ${{ version: now ?? "?" }}`}`}
                      </span>
                    );
                  })}
                  {copies.some((copy) => copy.provider === "codex") ? (
                    <span>{gt`Updating refreshes every Codex marketplace, not only this plugin's.`}</span>
                  ) : null}
                </span>
              }
              control={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!canUpdate || updating !== null}
                  aria-label={gt`Update ${{ plugin: name }} in every agent`}
                  onClick={() => void update(name)}
                >
                  {updating === name ? <Spinner size="sm" /> : null}
                  <T context="updates a plugin">Update</T>
                </Button>
              }
            />
          );
        })
      )}
    </SettingsSection>
  );
}
