import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  REVIEW_GUIDE_DISCONNECTED,
  reviewGuideState,
} from "@t3tools/client-runtime/review-guide-tour";
import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages, msg } from "gt-react-native";
import { useRef, useState } from "react";
import { usePullRequestConnected } from "../usePullRequestConnected";
import { appAtomRegistry } from "../../../state/atom-registry";
import { composerPullRequests } from "../../../state/pull-requests";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { pullRequestTarget, type PullRequestParams } from "../usePullRequestDiff";

export function useReviewGuidesEnabled(params: PullRequestParams) {
  const settings = useAtomValue(
    serverEnvironment.settingsValueAtom(pullRequestTarget(params).environmentId),
  );
  return settings?.reviewGuidesEnabled === true;
}

export function useReviewGuide(params: PullRequestParams, visible = true) {
  const m = useMessages();
  const target = pullRequestTarget(params);
  const enabled = useReviewGuidesEnabled(params);
  const guideAtom = enabled ? composerPullRequests.reviewGuide(target) : null;
  const query = useEnvironmentQuery(guideAtom);
  const connected = usePullRequestConnected(target.environmentId);
  const permitted = useAtomValue(
    composerPullRequests.generateReviewGuide.permissionAtom(target.environmentId),
  );
  const canWrite = connected && permitted;
  const generate = useAtomCommand(composerPullRequests.generateReviewGuide, {
    reportFailure: false,
  });
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const { running, polling, disconnected } = reviewGuideState(query.data, {
    readError: query.error,
    starting,
    connected,
  });
  const refresh = query.refresh;
  // Separate from polling, so a change in the run does not read again at once.
  useFocusEffect(() => {
    if (guideAtom && visible) refresh();
  });
  useFocusEffect(() => {
    if (!guideAtom || !visible || !polling) return;
    const timer = setInterval(() => {
      // Refreshing interrupts an in-flight read, so a read slower than the interval would never land.
      if (appAtomRegistry.get(guideAtom).waiting) return;
      refresh();
    }, 5_000);
    return () => clearInterval(timer);
  });
  const write = async () => {
    if (!enabled || !canWrite || running || pending.current) return;
    pending.current = true;
    setStarting(true);
    setError(null);
    const result = await generate(target);
    pending.current = false;
    setStarting(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : m(msg("Could not start the review guide.")),
      );
    }
  };
  return {
    ...query,
    error: disconnected ? m(REVIEW_GUIDE_DISCONNECTED) : query.error,
    disconnected,
    enabled,
    canWrite,
    running,
    write,
    startError: error,
  };
}
