import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { useFocusEffect } from "@react-navigation/native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMessages, msg } from "gt-react-native";
import { useCallback, useRef, useState } from "react";
import { useAppForeground } from "../../../lib/appState";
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
  // A failed read keeps the last good answer, whose Running run can no longer be confirmed.
  const running = starting || (!query.error && query.data?.run?._tag === "Running");
  const foreground = useAppForeground();
  const refresh = query.refresh;
  useFocusEffect(
    useCallback(() => {
      if (!guideAtom || !visible || !foreground) return;
      refresh();
      if (!running) return;
      const timer = setInterval(() => {
        // Refreshing interrupts an in-flight read, so a read slower than the interval would never land.
        if (appAtomRegistry.get(guideAtom).waiting) return;
        refresh();
      }, 5_000);
      return () => clearInterval(timer);
    }, [foreground, guideAtom, refresh, running, visible]),
  );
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
  return { ...query, enabled, canWrite, running, write, startError: error };
}
