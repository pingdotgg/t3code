import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useGT, plural, part } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import type { ThreadFeedEntry } from "../../lib/threadActivity";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useEnvironmentScope } from "../../state/session";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { setReviewSelectedSectionId } from "../review/reviewState";
import {
  createThreadTurnChangesCache,
  type ObservedFileChange,
  type ThreadTurnChangeSummary,
} from "./thread-changes-summary";

const FILES_PER_PAGE = 16;

export function useThreadTurnChanges(
  threadRef: ScopedThreadRef | null,
  feed: ReadonlyArray<ThreadFeedEntry>,
  workspaceRoot: string | null,
) {
  const thread = useQuietThreadStructure(threadRef);
  const [summarize] = useState(() => createThreadTurnChangesCache());
  const checkpoints = thread?.projection.checkpoints;
  const checkpointScopes = thread?.projection.checkpointScopes;
  const threadId = threadRef?.threadId;
  return useMemo(() => {
    const observedItems: ObservedFileChange[] = [];
    if (threadId !== undefined) {
      for (const entry of feed) {
        if (entry.type !== "activity-group") continue;
        for (const { projectedItem } of entry.activities) {
          if (
            projectedItem.item.type === "file_change" &&
            projectedItem.visibility === "local" &&
            projectedItem.sourceThreadId === threadId
          ) {
            observedItems.push(projectedItem.item);
          }
        }
      }
    }
    return summarize({
      projection: checkpoints && checkpointScopes ? { checkpoints, checkpointScopes } : null,
      observedItems,
      workspaceRoot,
    });
  }, [checkpoints, checkpointScopes, feed, summarize, threadId, workspaceRoot]);
}

export function ThreadTurnChanges(props: {
  readonly summary: ThreadTurnChangeSummary;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onWillExpand?: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const canReviewTurn = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const [expanded, setExpanded] = useState(false);
  const [shownFileCount, setShownFileCount] = useState(FILES_PER_PAGE);
  const { additions, deletions, count, groups, sectionId } = props.summary;
  const files = gt`${plural(
    { count: count },
    { one: part`${{ count }} file`, other: part`${{ count }} files` },
  )}`;
  const formattedAdditions = additions === null ? null : `+${formatDiffCount(additions)}`;
  const formattedDeletions = deletions === null ? null : `−${formatDiffCount(deletions)}`;
  const openReview = (path?: string) => {
    if (!canReviewTurn || sectionId === null) return;
    setReviewSelectedSectionId(scopedThreadKey(props.environmentId, props.threadId), sectionId);
    navigation.navigate("ThreadReview", {
      environmentId: props.environmentId,
      threadId: props.threadId,
      ...(path === undefined ? {} : { initialTurnFile: { sectionId, path } }),
    });
  };
  const totalKnownFiles = groups.reduce((total, group) => total + group.files.length, 0);
  const visibleGroups = [];
  if (expanded) {
    let remaining = shownFileCount;
    for (const group of groups) {
      const files = group.files.slice(0, remaining);
      if (files.length === 0) continue;
      visibleGroups.push({ ...group, files });
      remaining -= files.length;
      if (remaining <= 0) break;
    }
  }

  return (
    <View className="mt-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={[gt`Turn changes`, files, formattedAdditions, formattedDeletions]
          .filter(Boolean)
          .join(", ")}
        className="min-h-11 flex-row items-center gap-2 self-start active:opacity-65"
        onPress={() => {
          props.onWillExpand?.();
          setExpanded((value) => !value);
        }}
      >
        <SymbolView name="doc.text" size={13} tintColorClassName="accent-foreground-muted" />
        <Text textRole="footnote" className="text-foreground-secondary">
          {files}
        </Text>
        {formattedAdditions === null ? null : (
          <Text textRole="footnote" className="tabular-nums text-adaptive-emerald-700-300">
            {formattedAdditions}
          </Text>
        )}
        {formattedDeletions === null ? null : (
          <Text textRole="footnote" className="tabular-nums text-adaptive-rose-700-300">
            {formattedDeletions}
          </Text>
        )}
        <SymbolView
          name={expanded ? "chevron.down" : "chevron.right"}
          size={10}
          tintColorClassName="accent-foreground-muted"
        />
      </Pressable>
      {expanded ? (
        <View className="pb-2 pl-5">
          {visibleGroups.map((group) => (
            <View key={group.id}>
              {(groups.length > 1 || group.id !== ".") && group.name ? (
                <Text textRole="footnote" className="py-1 font-t3-medium text-foreground-secondary">
                  {group.name}
                </Text>
              ) : null}
              {group.files.map((file) => {
                const canOpenFile =
                  canReviewTurn && sectionId !== null && file.reviewPath !== undefined;
                const name = (
                  <Text
                    textRole="footnote"
                    className="min-w-0 shrink text-foreground-secondary"
                    numberOfLines={1}
                  >
                    {file.path}
                  </Text>
                );
                return canOpenFile ? (
                  <Pressable
                    key={file.path}
                    accessibilityRole="button"
                    className="min-h-11 flex-row items-center gap-2 self-start active:opacity-65"
                    onPress={() => openReview(file.reviewPath)}
                  >
                    {name}
                    <SymbolView
                      name="chevron.right"
                      size={9}
                      tintColorClassName="accent-foreground-muted"
                    />
                  </Pressable>
                ) : (
                  <View key={file.path} className="min-h-7 justify-center">
                    {name}
                  </View>
                );
              })}
            </View>
          ))}
          {shownFileCount < totalKnownFiles ? (
            <Pressable
              accessibilityRole="button"
              className="min-h-11 justify-center self-start active:opacity-65"
              onPress={() => setShownFileCount((value) => value + FILES_PER_PAGE)}
            >
              <Text textRole="footnote" className="text-foreground-secondary">
                {gt`Load more files`}
              </Text>
            </Pressable>
          ) : null}
          {canReviewTurn && sectionId !== null ? (
            <Pressable
              accessibilityRole="button"
              className="min-h-11 justify-center self-start active:opacity-65"
              onPress={() => openReview()}
            >
              <Text textRole="footnote" className="font-t3-medium text-foreground">
                {gt`Review changes`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
