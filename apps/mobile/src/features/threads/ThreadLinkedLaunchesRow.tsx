import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { untrackedDelegatedLaunches } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { cn } from "../../lib/cn";
import { useDelegatedThreadShells } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

/**
 * Threads launched on a linked environment for this one. Lists hide them under this thread, and
 * only those started as one of its tasks appear in its feed, so the rest are reached from here.
 */
export function ThreadLinkedLaunchesRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const ref = scopeThreadRef(props.environmentId, props.threadId);
  const subagents = useAtomValue(
    environmentThreadDetails.threadAtom(ref),
    (thread) => thread?.projection.subagents,
  );
  const launches = untrackedDelegatedLaunches(useDelegatedThreadShells(ref), subagents);
  const openLinkedThread = useOpenLinkedThread();
  const gt = useGT();
  if (launches.length === 0) return null;
  return (
    <View
      className={cn(
        "flex-row items-center gap-2 py-2 pl-4",
        Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen",
      )}
    >
      <SymbolView
        name="arrow.triangle.branch"
        size={12}
        tintColorClassName="accent-foreground-muted"
      />
      <Text className="text-xs text-foreground-muted">
        <T>Lineage</T>
      </Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} className="flex-1">
        <View className="flex-row gap-1 pr-4">
          {launches.map((launch) => (
            <Pressable
              key={`${launch.environmentId}/${launch.id}`}
              accessibilityRole="button"
              accessibilityLabel={gt`Open ${{ title: launch.title }}`}
              className="max-w-48 flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1"
              onPress={() =>
                openLinkedThread({ environmentId: launch.environmentId, threadId: launch.id })
              }
            >
              <Text className="shrink text-xs text-foreground" numberOfLines={1}>
                {launch.title}
              </Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}
