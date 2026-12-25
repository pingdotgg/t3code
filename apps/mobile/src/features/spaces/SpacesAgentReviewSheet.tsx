import { useAtomValue } from "@effect/atom-react";
import {
  finishSpaceAgentReview,
  keepSpaceAgentChanges,
  rejectedSpaceAgentChanges,
  spaceActorLabel,
  spaceAgentReviewErrorMessage,
  spaceAgentReviewItems,
  spaceAgentReviewKey,
  spaceAgentReviewPending,
  spaceAgentReviewStateFor,
  spaceAgentRun,
  unkeepSpaceAgentChange,
  unrejectSpaceAgentChanges,
  type SpaceAgentReviewMemory,
  type SpaceAgentReviewState,
  type SpaceAgentRun,
} from "@t2code/client-runtime/spaces";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { SpaceBlockId, SpacePageId } from "@t2code/contracts/spaces";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Sheet } from "../../components/ui/Sheet";
import { formatCompactRelativeTime } from "@t2code/client-runtime/relative-time";
import { useEnvironmentQuery } from "../../state/query";
import { spacesEnvironment, useSpacesReadAccess } from "../../state/spaces";
import { restoreForReview } from "./agentReviewActions";
import {
  rejectAllKeys,
  rejectAvailability,
  rejectKeys,
  reviewButton,
  reviewRows,
  undoRejectKeys,
} from "./agentReviewSheet";
import { agentPreferences } from "./agentPreferences";
import { SpacesAgentReviewRow } from "./SpacesAgentReviewRow";

function ReviewSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly run: SpaceAgentRun;
  readonly lastAt: string | null;
  readonly state: SpaceAgentReviewState;
  readonly onState: (state: SpaceAgentReviewState) => void;
  readonly dirty: boolean;
  readonly pending: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const insets = useSafeAreaInsets();
  const { environmentId, pageId, run, state } = props;
  const canOperate = useAtomValue(
    spacesEnvironment.restorePageRevision.permissionAtom(environmentId),
  );
  const diffQuery = useEnvironmentQuery(
    spacesEnvironment.pageRevisionDiff({
      environmentId,
      input: { environmentId, pageId, fromRevision: run.first - 1, toRevision: run.last },
    }),
  );
  const needsLater = run.last < run.current;
  const laterQuery = useEnvironmentQuery(
    needsLater
      ? spacesEnvironment.pageRevisionDiff({
          environmentId,
          input: { environmentId, pageId, fromRevision: run.last },
        })
      : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now] = useState(Date.now);
  const diff = diffQuery.data;
  const later = laterQuery.data;
  const waitingForLater = needsLater && later === null && laterQuery.error === null;
  const items =
    diff?.status === "ready" && !waitingForLater
      ? spaceAgentReviewItems({ diff, later, state })
      : [];
  const guard = rejectAvailability({ canOperate, dirty: props.dirty, pending: props.pending });
  const rows = reviewRows(items, guard !== "forbidden");
  const pendingCount = spaceAgentReviewPending(items);
  const rejectAll = diff === null || items.length === 0 ? null : rejectAllKeys(run, items, diff);

  const commit = (next: SpaceAgentReviewState) => {
    if (diff?.status !== "ready") return;
    props.onState(
      finishSpaceAgentReview(next, spaceAgentReviewItems({ diff, later, state: next })),
    );
  };
  const nothingLeft = items.length > 0 && pendingCount === 0 && !state.done;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Persist on this device that a comparison with nothing to decide (only moved or later-edited blocks) is finished, so the pill reads "Review again".
  useEffect(() => {
    if (nothingLeft) commit(state);
  });
  const work = async (job: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await job();
    } catch (failure) {
      setError(resolve(spaceAgentReviewErrorMessage(failure)));
    }
    setBusy(false);
  };
  const reject = (keys: ReturnType<typeof rejectKeys>, ids: readonly SpaceBlockId[]) =>
    work(async () => {
      const { result, expectedRevision } = await restoreForReview(
        { environmentId, pageId, run },
        keys,
      );
      if (result.revision > expectedRevision)
        commit(rejectedSpaceAgentChanges(state, result.revision, ids));
      const { skipped } = result;
      setNotice(
        skipped > 0
          ? gt`${plural(
              { skipped },
              {
                one: part`${{ skipped }} block was kept because it changed later or can't come back`,
                other: part`${{ skipped }} blocks were kept because they changed later or can't come back`,
              },
            )}`
          : gt`Rejected`,
      );
    });
  const undoReject = (revision: number) =>
    work(async () => {
      const { result, expectedRevision } = await restoreForReview(
        { environmentId, pageId, run },
        undoRejectKeys(revision),
      );
      if (result.revision > expectedRevision) commit(unrejectSpaceAgentChanges(state, revision));
    });
  const pendingIds = items
    .filter((item) => item.state === "pending")
    .map((item) => item.change.blockId);

  return (
    <Sheet title={gt`Review changes`} onClose={props.onClose} dismissDisabled={busy}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
      >
        <Text className="text-sm text-foreground-muted">
          {props.lastAt === null
            ? gt`By ${{ who: spaceActorLabel(run.actor, {}, resolve) }}`
            : gt`By ${{ who: spaceActorLabel(run.actor, {}, resolve) }} · ${{ time: formatCompactRelativeTime(props.lastAt, resolve, now) }}`}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {gt`Undo an agent's edits block by block. Rejecting brings back the earlier content as your edit, and you can undo it.`}
        </Text>
        {guard === "save_first" ? (
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground-muted">
            {gt`Finish editing first. Reject works on the saved page.`}
          </Text>
        ) : null}
        {diff?.status === "unavailable" ? (
          <Text className="text-foreground-muted">
            {gt`These changes are no longer kept in version history.`}
          </Text>
        ) : diff === null || waitingForLater ? (
          <Text className="text-foreground-muted">{diffQuery.error ?? gt`Loading changes…`}</Text>
        ) : items.length === 0 ? (
          <Text className="text-foreground-muted">{gt`No agent changes to review on this page.`}</Text>
        ) : (
          <>
            {rows.map((row) => (
              <SpacesAgentReviewRow
                key={row.item.change.blockId}
                row={row}
                busy={busy}
                locked={guard !== "ready"}
                onKeep={() => commit(keepSpaceAgentChanges(state, [row.item.change.blockId]))}
                onReject={() =>
                  void reject(rejectKeys(run, row.item.rejectIds), row.item.rejectIds)
                }
                onUndo={() =>
                  row.undo === "keep"
                    ? commit(unkeepSpaceAgentChange(state, row.item.change.blockId))
                    : row.item.rejectedAt === null
                      ? undefined
                      : void undoReject(row.item.rejectedAt)
                }
              />
            ))}
            {diff?.status === "ready" && diff.truncated ? (
              <Text className="text-sm text-foreground-muted">
                {gt`Showing the first ${{ count: String(diff.changes.length) }} changes`}
              </Text>
            ) : null}
            {!run.complete ? (
              <Text className="text-sm text-foreground-muted">
                {gt`Earlier edits from this run are no longer kept.`}
              </Text>
            ) : null}
            {pendingCount > 0 ? (
              <View className="gap-2">
                <View className="flex-row flex-wrap gap-2">
                  <ControlPill
                    variant="pill"
                    label={gt`Keep all`}
                    disabled={busy}
                    onPress={() => commit(keepSpaceAgentChanges(state, pendingIds))}
                  />
                  <ControlPill
                    variant="pill"
                    label={gt`Reject all`}
                    disabled={busy || rejectAll === null || guard !== "ready"}
                    onPress={() => {
                      if (rejectAll !== null) void reject(rejectAll.keys, rejectAll.ids);
                    }}
                  />
                </View>
                {rejectAll === null ? (
                  <Text className="text-sm text-foreground-muted">
                    {gt`Too many changes to reject at once. Use Version history.`}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </>
        )}
        {notice === null ? null : (
          <Text accessibilityLiveRegion="polite" className="text-sm text-foreground">
            {notice}
          </Text>
        )}
        {error === null ? null : (
          <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
            {error}
          </Text>
        )}
      </ScrollView>
    </Sheet>
  );
}

/** Remembers, on this device, what was decided about each page's latest agent run. */
function useReviewMemory(enabled: boolean) {
  const [memory, setMemory] = useState<SpaceAgentReviewMemory | null>(null);
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Read the review decisions from persisted preferences, which React does not own.
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void agentPreferences.readAgentReviews().then(
      (stored) => active && setMemory(stored ?? {}),
      () => active && setMemory({}),
    );
    return () => {
      active = false;
    };
  }, [enabled]);
  return memory;
}

/** Review changes for the page's latest agent run; absent on servers that cannot review. */
export function SpacesAgentReviewButton(props: {
  readonly environmentId: EnvironmentId;
  readonly pageId: SpacePageId;
  readonly dirty: boolean;
  readonly pending: boolean;
}) {
  const gt = useGT();
  const { environmentId, pageId } = props;
  const access = useSpacesReadAccess(environmentId);
  const features = access.capability?.version === 2 ? access.capability.features : undefined;
  const supported =
    features?.agentReview === true &&
    features.pageHistory === true &&
    features.revisionActors === true;
  const revisions = useEnvironmentQuery(
    supported
      ? spacesEnvironment.pageRevisions({ environmentId, input: { environmentId, pageId } })
      : null,
  ).data;
  const stored = useReviewMemory(supported);
  const [local, setLocal] = useState<SpaceAgentReviewMemory>({});
  const [open, setOpen] = useState(false);
  const run = revisions === null ? null : spaceAgentRun(revisions);
  const key = spaceAgentReviewKey(environmentId, pageId);
  const memory = stored === null ? null : { ...stored, ...local };
  const state = run === null || memory === null ? null : spaceAgentReviewStateFor(memory, key, run);
  const kind = reviewButton({ features, run, state });
  if (kind === null || run === null || state === null) return null;
  const lastAt = revisions?.entries.find((entry) => entry.revision === run.last)?.createdAt ?? null;
  return (
    <>
      <ControlPill
        variant="pill"
        label={kind === "review" ? gt`Review changes` : gt`Review again`}
        onPress={() => setOpen(true)}
      />
      {open ? (
        <ReviewSheet
          environmentId={environmentId}
          pageId={pageId}
          run={run}
          lastAt={lastAt}
          state={state}
          onState={(next) => {
            setLocal((current) => ({ ...current, [key]: next }));
            void agentPreferences.recordAgentReview(key, next).catch(() => undefined);
          }}
          dirty={props.dirty}
          pending={props.pending}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}
