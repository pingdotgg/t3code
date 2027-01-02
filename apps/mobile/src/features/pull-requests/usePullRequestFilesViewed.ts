import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { usePullRequestConnected } from "./usePullRequestConnected";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { useMessages, msg } from "gt-react-native";
import { use, useState } from "react";
import {
  composerPullRequests,
  filesViewedReadsFamily,
  filesViewedReadsKey,
} from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { pullRequestReviewKey } from "@t3tools/client-runtime/pull-request-review-drafts";
import { viewedOverlay, type ViewedState } from "./pullRequestFilesViewed";

export function usePullRequestFilesViewed(params: PullRequestParams, pr: PullRequestDetail | null) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const target = pullRequestTarget(params);
  const scopeKey = pullRequestReviewKey(params);
  const supported = Boolean(pr?.capabilities.viewedFiles);
  const permission = useAtomValue(
    composerPullRequests.setFilesViewed.permissionAtom(target.environmentId),
  );
  const connected = usePullRequestConnected(params.environmentId);
  const allowed = connected && permission;
  const query = useEnvironmentQuery(supported ? composerPullRequests.filesViewed(target) : null);
  const refresh = useAtomRefresh(composerPullRequests.filesViewed(target));
  const readsAtom = filesViewedReadsFamily(filesViewedReadsKey(target));
  const reads = useAtomValue(readsAtom);
  const write = useAtomCommand(composerPullRequests.setFilesViewed, { reportFailure: false });
  const [state, setState] = useState<ViewedState>({ key: scopeKey, presses: {}, error: null });
  // Kept apart from `presses`, which a failed write clears, so a file marked here stays listed.
  const [marked, setMarked] = useState({ key: scopeKey, paths: new Set<string>() });
  const markedPaths = marked.key === scopeKey ? marked.paths : null;
  const presses = state.key === scopeKey ? state.presses : {};
  const error = state.key === scopeKey ? state.error : null;
  const overlay = viewedOverlay(presses, reads);
  const update = (change: (current: ViewedState) => ViewedState) =>
    setState((current) =>
      change(current.key === scopeKey ? current : { key: scopeKey, presses: {}, error: null }),
    );
  const serverViewed = (path: string) =>
    query.data?.files.some((file) => file.path === path && file.state === "viewed") ?? false;
  const isViewed = (path: string) => overlay[path] ?? serverViewed(path);
  /** `revision` is the shown file's blob id, so a push after the read is not marked viewed. */
  const toggle = async (path: string, revision?: string) => {
    if (!supported || !allowed || !query.data) return;
    const viewed = !isViewed(path);
    const version = (presses[path]?.version ?? 0) + 1;
    setMarked((current) => ({
      key: scopeKey,
      paths: new Set(current.key === scopeKey ? current.paths : []).add(path),
    }));
    update((current) => ({
      ...current,
      error: null,
      presses: { ...current.presses, [path]: { viewed, version, awaitingReadAfter: undefined } },
    }));
    const response = await write({
      ...target,
      input: { ...target.input, files: [{ path, viewed, ...(revision ? { revision } : {}) }] },
    });
    // A read completed by the time the write lands may predate it; the next one carries it.
    const readsAtWrite = registry.get(readsAtom).count;
    setState((current) => {
      if (current.key !== scopeKey || current.presses[path]?.version !== version) return current;
      if (response._tag === "Success")
        return {
          ...current,
          presses: {
            ...current.presses,
            [path]: { viewed, version, awaitingReadAfter: readsAtWrite },
          },
        };
      const rest = { ...current.presses };
      delete rest[path];
      const cause = squashAtomCommandFailure(response);
      return {
        ...current,
        presses: rest,
        error:
          cause instanceof Error
            ? (errorDisplayMessage(cause, m) ?? cause.message)
            : m(msg("Could not update viewed files.")),
      };
    });
    refresh();
  };
  return {
    supported,
    canToggle: supported && allowed && Boolean(query.data),
    isViewed,
    toggledHere: (path: string) => markedPaths?.has(path) === true,
    toggle,
    error: error ?? query.error,
    truncated: query.data?.truncated,
  };
}
