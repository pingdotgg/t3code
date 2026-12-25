import { StackActions, useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t2code/client-runtime/environment";
import {
  spaceActorLabel,
  spaceAgentChanges,
  spaceLatestEdit,
  type SpacePageNavigationTarget,
} from "@t2code/client-runtime/spaces";
import { resolveProviderInstanceDisplayName } from "@t2code/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type {
  SpaceBlockId,
  SpacePageRevisionEntry,
  SpacePageSummary,
} from "@t2code/contracts/spaces";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { formatCompactRelativeTime } from "@t2code/client-runtime/relative-time";
import { useEnvironmentServerConfig, useThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { spacesEnvironment, useSpacesReadAccess } from "../../state/spaces";
import { activityBase, agentPreferences, spacesSeenKey } from "./agentPreferences";
import type { SpacesPageReader } from "./reader";
import { SpacesAgentReviewButton } from "./SpacesAgentReviewSheet";
import { SpacesAskAgentButton } from "./SpacesAskAgentSheet";
import { SpacesMarkdownActions } from "./SpacesMarkdownActions";
import { SpacesSessionsButton } from "./SpacesSessionsSheet";

const NO_BLOCKS: ReadonlySet<SpaceBlockId> = new Set();

type Seen = { readonly key: string; readonly loaded: boolean; readonly base: number | null };

interface SpacePageActivity {
  readonly enabled: boolean;
  readonly latest: SpacePageRevisionEntry | null;
  readonly changed: ReadonlySet<SpaceBlockId>;
  readonly many: boolean;
  readonly dismiss: () => void;
}

/**
 * Which blocks agents changed since this device last looked at the page, and who saved it last.
 * The first visit lights up nothing; Clear counts the page as seen up to its current revision.
 */
export function useSpacePageActivity(
  target: Pick<SpacePageNavigationTarget, "environmentId" | "pageId">,
  revision: number | null,
): SpacePageActivity {
  const { environmentId, pageId } = target;
  const access = useSpacesReadAccess(environmentId);
  const enabled =
    access.capability?.version === 2 && access.capability.features?.revisionActors === true;
  const result = useEnvironmentQuery(
    enabled
      ? spacesEnvironment.pageRevisions({ environmentId, input: { environmentId, pageId } })
      : null,
  ).data;
  const key = spacesSeenKey(environmentId, pageId);
  const current = revision ?? result?.revision ?? null;
  const [seen, setSeen] = useState<Seen>({ key, loaded: false, base: null });
  const loaded = seen.key === key && seen.loaded;
  if (loaded && seen.base === null && current !== null)
    setSeen({ key, loaded: true, base: current });
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Read the revision this device last saw from persisted preferences, which React does not own.
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const settle = (stored: number | null) => {
      if (active) setSeen({ key, loaded: true, base: activityBase(stored, null) });
    };
    void agentPreferences.readSeenRevision(key).then(settle, () => settle(null));
    return () => {
      active = false;
    };
  }, [enabled, key]);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Persist the revision this device has seen to preferences, which React does not own.
  useEffect(() => {
    if (enabled && loaded && current !== null)
      void agentPreferences.recordSeenRevision(key, current).catch(() => undefined);
  }, [enabled, loaded, key, current]);
  const changes =
    result === null || result === undefined || !loaded || seen.base === null
      ? null
      : spaceAgentChanges(result.entries, seen.base);
  return {
    enabled,
    latest: result === null || result === undefined ? null : spaceLatestEdit(result),
    changed: changes?.blockIds ?? NO_BLOCKS,
    many: changes?.many ?? false,
    dismiss: () => {
      if (current === null) return;
      setSeen({ key, loaded: true, base: current });
      if (enabled) void agentPreferences.recordSeenRevision(key, current).catch(() => undefined);
    },
  };
}

function EditedBy(props: {
  readonly environmentId: EnvironmentId;
  readonly entry: SpacePageRevisionEntry;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const { environmentId, entry } = props;
  const [now] = useState(Date.now);
  const actor = entry.actor;
  const threadId = actor?.kind === "agent" ? actor.threadId : undefined;
  const shell = useThreadShell(
    threadId === undefined ? null : scopeThreadRef(environmentId, threadId),
  );
  const config = useEnvironmentServerConfig(environmentId);
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === shell?.providerInstanceId,
  );
  const time = formatCompactRelativeTime(entry.createdAt, resolve, now);
  if (actor === null)
    return <Text className="text-sm text-foreground-muted">{gt`Edited · ${{ time }}`}</Text>;
  const who = spaceActorLabel(
    actor,
    provider === undefined ? {} : { providerName: resolveProviderInstanceDisplayName(provider) },
    resolve,
  );
  const open =
    threadId !== undefined && shell !== null
      ? () => navigation.dispatch(StackActions.push("Thread", { environmentId, threadId }))
      : undefined;
  return (
    <Text
      accessibilityRole={open ? "link" : undefined}
      className="text-sm text-foreground-muted"
      onPress={open}
    >
      {actor.kind === "user"
        ? gt`Edited by you · ${{ time }}`
        : gt`Edited by ${{ who }} · ${{ time }}`}
    </Text>
  );
}

/** Who saved the page last, the blocks agents changed, and the page's agent and Markdown actions. */
export function SpacesPageActivity(props: {
  readonly environmentId: EnvironmentId;
  readonly page: SpacePageSummary;
  readonly reader: SpacesPageReader;
  readonly activity: SpacePageActivity;
}) {
  const gt = useGT();
  const { activity, environmentId, page, reader } = props;
  const snapshot = useSyncExternalStore(reader.subscribe, reader.getSnapshot);
  const editorState = useSyncExternalStore(reader.editing.subscribe, reader.editing.getSnapshot);
  const dirty = snapshot.session.dirty;
  const pending = snapshot.session.pending !== null;
  const count = activity.changed.size;
  return (
    <View className="gap-2">
      {activity.enabled && activity.latest !== null ? (
        <EditedBy environmentId={environmentId} entry={activity.latest} />
      ) : null}
      {activity.enabled && (count > 0 || activity.many) ? (
        <View className="flex-row flex-wrap items-center gap-2">
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
            {activity.many
              ? gt`Blocks changed by agents`
              : gt`${plural(
                  { count },
                  {
                    one: part`${{ count }} block changed by agents`,
                    other: part`${{ count }} blocks changed by agents`,
                  },
                )}`}
          </Text>
          <ControlPill variant="pill" label={gt`Clear`} onPress={activity.dismiss} />
        </View>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <SpacesAskAgentButton
          environmentId={environmentId}
          pageId={page.id}
          blockId={editorState.focus?.publication.block.id}
          dirty={dirty}
          pending={pending}
        />
        <SpacesSessionsButton environmentId={environmentId} pageId={page.id} />
        <SpacesAgentReviewButton
          environmentId={environmentId}
          pageId={page.id}
          dirty={dirty}
          pending={pending}
        />
        <SpacesMarkdownActions
          environmentId={environmentId}
          page={page}
          dirty={dirty}
          pending={pending}
          focused={editorState.focus !== null}
        />
      </View>
    </View>
  );
}
