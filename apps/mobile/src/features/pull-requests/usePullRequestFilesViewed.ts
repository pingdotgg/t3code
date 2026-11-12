import { msg, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { useReviewFileProgress } from "@t3tools/client-runtime/review-file-progress";
import type { PullRequestDetail } from "@t3tools/contracts";
import { useCallback, useMemo, useState } from "react";
import { usePullRequestConnected } from "./usePullRequestConnected";
import { composerPullRequests } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { pullRequestReviewKey } from "@t3tools/client-runtime/pull-request-review-drafts";

export function usePullRequestFilesViewed(params: PullRequestParams, pr: PullRequestDetail | null) {
  const messages = useMessages();
  const target = pullRequestTarget(params);
  const supported = Boolean(pr?.capabilities.viewedFiles);
  const permission = useAtomValue(
    composerPullRequests.setFilesViewed.permissionAtom(target.environmentId),
  );
  const connected = usePullRequestConnected(params.environmentId);
  const query = useEnvironmentQuery(supported ? composerPullRequests.filesViewed(target) : null);
  const write = useAtomCommand(composerPullRequests.setFilesViewed, { reportFailure: false });
  const [error, setError] = useState<string | null>(null);
  const save = useCallback(
    (files: ReadonlyArray<{ path: string; viewed: boolean }>) =>
      write({
        environmentId: pullRequestTarget(params).environmentId,
        input: { ...pullRequestTarget(params).input, files },
      }),
    [params, write],
  );
  const onError = useCallback(
    () => setError(messages(msg("Could not update viewed files."))),
    [messages],
  );
  const scopeKey = pullRequestReviewKey(params);
  const [marked, setMarked] = useState({ key: scopeKey, paths: new Set<string>() });
  const progress = useReviewFileProgress({
    scopeKey,
    enabled: supported,
    paths: query.data?.files.map((file) => file.path) ?? [],
    headSha: pr?.headSha,
    query,
    save,
    onError,
  });
  // Environment-backed marks are sparse; only a host-backed read inventories unviewed files too.
  const filePaths = useMemo(
    () =>
      pr?.capabilities.viewedFiles === "host" && query.data && !query.data.truncated
        ? query.data.files.map((file) => file.path)
        : null,
    [pr?.capabilities.viewedFiles, query.data],
  );
  const canToggle = supported && connected && permission && Boolean(query.data);
  const setViewed = (path: string, viewed: boolean) => {
    if (!canToggle) return;
    setError(null);
    setMarked((current) => ({
      key: scopeKey,
      paths: new Set(current.key === scopeKey ? current.paths : []).add(path),
    }));
    progress.setViewed(path, viewed);
  };
  const setManyViewed = (paths: ReadonlyArray<string>, viewed: boolean) => {
    for (const path of paths) setViewed(path, viewed);
  };
  return {
    ...progress,
    supported,
    ready: query.data !== null,
    filePaths,
    canToggle,
    toggledHere: (path: string) => marked.key === scopeKey && marked.paths.has(path),
    error: error ?? query.error,
    setViewed,
    setManyViewed,
    toggle: (path: string) => setViewed(path, !progress.isViewed(path)),
  };
}
