import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import {
  REVIEW_GUIDE_DISCONNECTED,
  reviewGuideState,
} from "@t3tools/client-runtime/review-guide-tour";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useMessages, msg } from "gt-react";
import { useState } from "react";

import { useEnvironmentConnected } from "~/state/environments";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../../ui/toast";
import { readableFailure } from "../pullRequestDetail.logic";
import { guideRunKey, useGuideRunStore } from "./guideRunStore";

export function useReviewGuideWriter({
  enabled,
  environmentId,
  reference,
  title,
}: {
  enabled: boolean;
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  title: string | null;
}) {
  const m = useMessages();
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    enabled ? pullRequestEnvironment.reviewGuide({ environmentId, input: reference }) : null,
  );
  const connected = useEnvironmentConnected(environmentId);
  const canWrite = useAtomValue(
    pullRequestEnvironment.generateReviewGuide.permissionAtom(environmentId),
  );
  const generate = useAtomCommand(pullRequestEnvironment.generateReviewGuide, {
    reportFailure: false,
  });
  const [starting, setStarting] = useState(false);
  const { running, disconnected } = reviewGuideState(data, {
    readError: error,
    starting,
    connected,
  });

  // A run reported by the server is watched where its answer lands (state/pullRequests.ts).
  const write = async () => {
    if (!enabled || running) return;
    setStarting(true);
    useGuideRunStore.getState().watch({
      environmentId,
      reference,
      title,
      previousGuideAt: data?.guide?.generatedAt ?? null,
      previousFailedAt: data?.run?._tag === "Failed" ? data.run.failedAt : null,
      since: Date.now(),
    });
    const result = await generate({ environmentId, input: reference });
    setStarting(false);
    if (result._tag === "Failure") {
      useGuideRunStore.getState().settle(guideRunKey(environmentId, reference));
      toastManager.add({
        type: "error",
        title: m(msg("Could not start a review guide")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("Check the review guide model in Settings → Source control & issues.")),
        ),
      });
    }
  };

  return {
    data,
    error: disconnected ? m(REVIEW_GUIDE_DISCONNECTED) : error,
    disconnected,
    isPending,
    running,
    canWrite: enabled && canWrite,
    write,
    refresh,
  };
}
