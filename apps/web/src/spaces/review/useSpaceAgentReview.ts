import { useGT, useMessages, plural, part } from "gt-react";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  finishSpaceAgentReview,
  keepSpaceAgentChanges,
  rejectedSpaceAgentChanges,
  spaceAgentReviewErrorMessage,
  spaceAgentReviewItems,
  spaceAgentReviewKey,
  spaceAgentReviewRejectAll,
  spaceAgentReviewStateFor,
  spaceAgentRun,
  unkeepSpaceAgentChange,
  unrejectSpaceAgentChanges,
  type SpaceAgentReviewItem,
  type SpaceAgentReviewState,
} from "@t2code/client-runtime/spaces";
import { type SpaceBlockId, type SpacePageRestoreRevisionResult } from "@t2code/contracts/spaces";
import { useContext, useEffect, useState } from "react";

import { toastManager } from "~/components/ui/toast";
import { useEnvironmentQuery } from "~/state/query";
import { spacesEnvironment } from "~/state/spaces";
import { useSpacesFeatures } from "../pageActions";
import { restoreAgentRange } from "./restoreRange";
import { agentReviewSupported, type SpaceAgentReviewTarget } from "./reviewState";
import { useSpaceAgentReviewMemory } from "./reviewStorage";

/** The latest agent run of a page, what it changed, and the ways to keep, reject or undo each change. */
export function useSpaceAgentReview({ environmentId, pageId }: SpaceAgentReviewTarget) {
  const gt = useGT();
  const resolve = useMessages();
  const registry = useContext(RegistryContext);
  const supported = agentReviewSupported(useSpacesFeatures(environmentId));
  const canReject = useAtomValue(
    spacesEnvironment.restorePageRevision.permissionAtom(environmentId),
  );
  const revisionsInput = { environmentId, pageId };
  const revisions = useEnvironmentQuery(
    supported ? spacesEnvironment.pageRevisions({ environmentId, input: revisionsInput }) : null,
  );
  const run = revisions.data === null ? null : spaceAgentRun(revisions.data);
  const diffQuery = useEnvironmentQuery(
    run === null
      ? null
      : spacesEnvironment.pageRevisionDiff({
          environmentId,
          input: { ...revisionsInput, fromRevision: run.first - 1, toRevision: run.last },
        }),
  );
  const hasLater = run !== null && run.last < run.current;
  const laterQuery = useEnvironmentQuery(
    run === null || !hasLater
      ? null
      : spacesEnvironment.pageRevisionDiff({
          environmentId,
          input: { ...revisionsInput, fromRevision: run.last, toRevision: run.current },
        }),
  );
  const { memory, update } = useSpaceAgentReviewMemory();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const key = spaceAgentReviewKey(environmentId, pageId);
  const diff = diffQuery.data;
  const later = laterQuery.data;
  const state = run === null ? null : spaceAgentReviewStateFor(memory, key, run);
  const items =
    run === null || diff === null || state === null
      ? []
      : spaceAgentReviewItems({ diff, later, state });
  const settled = !hasLater || later !== null;
  const rejectAll = diff === null ? null : spaceAgentReviewRejectAll(items, diff);
  const pending = items.filter((item) => item.state === "pending");

  const remember = (change: (current: SpaceAgentReviewState) => SpaceAgentReviewState) => {
    if (run === null) return;
    update(key, run, (current) => {
      const next = change(current);
      return diff === null
        ? next
        : finishSpaceAgentReview(next, spaceAgentReviewItems({ diff, later, state: next }));
    });
  };

  const nothingLeft = items.length > 0 && settled && pending.length === 0 && state?.done === false;
  // oxlint-disable-next-line t2code/no-unreasoned-state-sync -- Persist on this device that a comparison with nothing to decide (only moved or later-edited blocks) is finished, so the header button goes away.
  useEffect(() => {
    if (nothingLeft) remember((current) => current);
  });

  const send = async (
    range: { revision: number; throughRevision: number; blockIds?: readonly SpaceBlockId[] },
    onSaved: (result: SpacePageRestoreRevisionResult, expectedRevision: number) => void,
  ) => {
    if (run === null || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const saved = await restoreAgentRange({ registry, environmentId, pageId, run, range });
      if (saved === null)
        setMessage(gt`Your latest edits are not saved yet. Try again in a moment.`);
      else onSaved(saved.result, saved.expectedRevision);
    } catch (error) {
      setMessage(resolve(spaceAgentReviewErrorMessage(error)));
    }
    setBusy(false);
  };

  const skippedNote = (skipped: number) =>
    skipped === 0
      ? {}
      : {
          description: gt`${plural(
            { skipped },
            {
              one: part`${{ skipped }} block was kept because it changed later or can't come back`,
              other: part`${{ skipped }} blocks were kept because they changed later or can't come back`,
            },
          )}`,
        };

  const reject = (
    blockIds: readonly SpaceBlockId[] | undefined,
    recorded: readonly SpaceBlockId[],
  ) =>
    run === null
      ? Promise.resolve()
      : send(
          {
            revision: run.first - 1,
            throughRevision: run.last,
            ...(blockIds === undefined ? {} : { blockIds }),
          },
          (result, expectedRevision) => {
            const count = result.restored;
            if (result.revision > expectedRevision)
              remember((current) => rejectedSpaceAgentChanges(current, result.revision, recorded));
            toastManager.add({
              type: "success",
              title: gt`${plural(
                { count },
                {
                  one: part`${{ count }} change rejected`,
                  other: part`${{ count }} changes rejected`,
                },
              )}`,
              ...skippedNote(result.skipped),
            });
          },
        );

  return {
    supported,
    run,
    revisions,
    diffQuery,
    diff,
    items,
    pending,
    settled,
    busy,
    message,
    canReject,
    state,
    rejectAllDisabled: rejectAll === null,
    keep: (item: SpaceAgentReviewItem) =>
      remember((current) => keepSpaceAgentChanges(current, [item.change.blockId])),
    unkeep: (item: SpaceAgentReviewItem) =>
      remember((current) => unkeepSpaceAgentChange(current, item.change.blockId)),
    keepAll: () =>
      remember((current) =>
        keepSpaceAgentChanges(
          current,
          pending.map((item) => item.change.blockId),
        ),
      ),
    reject: (item: SpaceAgentReviewItem) => reject(item.rejectIds, item.rejectIds),
    rejectAll: () =>
      rejectAll === null
        ? Promise.resolve()
        : reject(
            rejectAll.blockIds,
            pending.map((item) => item.change.blockId),
          ),
    undoReject: (item: SpaceAgentReviewItem) => {
      const rejectedAt = item.rejectedAt;
      if (rejectedAt === null) return Promise.resolve();
      return send(
        { revision: rejectedAt - 1, throughRevision: rejectedAt },
        (result, expectedRevision) => {
          if (result.revision > expectedRevision)
            remember((current) => unrejectSpaceAgentChanges(current, rejectedAt));
          toastManager.add({
            type: "success",
            title: gt`Rejection undone`,
            ...skippedNote(result.skipped),
          });
        },
      );
    },
  };
}
