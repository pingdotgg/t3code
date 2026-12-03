import type { EnvironmentId, FleetSearchMatch, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Alert, Pressable, Text, View } from "react-native";

import { useAtomCommand } from "../state/use-atom-command";
import { mtalkFleetEnvironment } from "./fleetState";

function formatSyncAge(iso: string | null): string {
  if (!iso) return "never";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

export function FleetSearchSection(props: {
  readonly query: string;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly onSelectThread?: (environmentId: EnvironmentId, threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const trimmed = props.query.trim();
  const primaryEnvId = props.environmentIds[0];
  const searchFleet = useAtomCommand(mtalkFleetEnvironment.searchCommand, { reportFailure: false });
  const [matchesState, setMatchesState] = useState<{
    readonly query: string;
    readonly items: ReadonlyArray<FleetSearchMatch>;
  }>({ query: "", items: [] });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- debounced RPC search against Fleet FTS5 mirror
  useEffect(() => {
    if (!primaryEnvId || trimmed.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchFleet({
        environmentId: primaryEnvId,
        input: {
          query: trimmed,
          limit: 12,
          includeArchived: true,
          includeLocal: true,
        },
      })
        .then((res) => {
          if (!cancelled && res._tag === "Success") {
            const filtered = res.value.matches.filter(
              (m) =>
                !m.reachable ||
                m.archived ||
                m.source === "tool" ||
                m.environmentId !== primaryEnvId,
            );
            setMatchesState({ query: trimmed, items: filtered });
          }
        })
        .catch(() => {
          if (!cancelled) setMatchesState({ query: trimmed, items: [] });
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [primaryEnvId, trimmed, searchFleet]);

  const matches = matchesState.query === trimmed ? matchesState.items : [];
  if (trimmed.length < 2 || matches.length === 0) return null;

  return (
    <View className="mt-4 px-4 pb-6">
      <Text className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <T>Other Macs &amp; Fleet Mirror</T>
      </Text>
      <View className="gap-2">
        {matches.map((match) => {
          const syncedAgo = formatSyncAge(match.lastSyncedAt);
          return (
            <Pressable
              key={`${match.environmentId}:${match.threadId}:${match.source}`}
              className="rounded-xl border border-border/60 bg-card/60 px-3.5 py-2.5"
              onPress={() => {
                if (!match.reachable) {
                  Alert.alert(
                    gt`${{ machine: match.machineLabel }} is asleep`,
                    gt`Last synced ${{ syncedAgo }}\n\n${{ title: match.title }}\n${{ snippet: match.snippet }}`,
                  );
                  return;
                }
                props.onSelectThread?.(match.environmentId, match.threadId);
              }}
            >
              <View className="flex-row items-center justify-between gap-2">
                <Text className="flex-1 text-sm font-medium text-foreground" numberOfLines={1}>
                  {match.title}
                </Text>
                <Text
                  className={
                    match.reachable
                      ? "text-2xs font-medium text-muted-foreground"
                      : "text-2xs font-medium text-warning"
                  }
                >
                  {match.reachable
                    ? match.machineLabel
                    : gt`${{ machine: match.machineLabel }} · asleep (${{ syncedAgo }})`}
                </Text>
              </View>
              <Text className="mt-0.5 text-xs text-muted-foreground" numberOfLines={1}>
                {[
                  match.projectTitle,
                  match.source === "tool" ? gt`tool call` : null,
                  match.archived ? gt`archived` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              {match.snippet ? (
                <Text className="mt-1 text-xs text-foreground/80" numberOfLines={2}>
                  {match.snippet}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
