import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useMessages, msg } from "gt-react";
import { useState } from "react";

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
  const { data, error, isPending } = useEnvironmentQuery(
    enabled ? pullRequestEnvironment.reviewGuide({ environmentId, input: reference }) : null,
  );
  const canWrite = useAtomValue(
    pullRequestEnvironment.generateReviewGuide.permissionAtom(environmentId),
  );
  const generate = useAtomCommand(pullRequestEnvironment.generateReviewGuide, {
    reportFailure: false,
  });
  const [starting, setStarting] = useState(false);
  // A failed read keeps the last good answer, whose Running run can no longer be confirmed.
  const running = starting || (error === null && data?.run?._tag === "Running");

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

  return { data, error, isPending, running, canWrite: enabled && canWrite, write };
}
