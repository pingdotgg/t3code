import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { usePullRequestConnected } from "./usePullRequestConnected";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { withPullRequestViewer } from "@t3tools/client-runtime/state/pull-requests";
import type { PullRequestDetail } from "@t3tools/contracts";
import { msg, useMessages } from "gt-react-native";
import { use, useEffect, useRef, useState } from "react";
import {
  composerPullRequests,
  filesViewedReadsFamily,
  filesViewedReadsKey,
} from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { viewedOverlay, type ViewedState } from "./pullRequestFilesViewed";

export function usePullRequestFilesViewed(params: PullRequestParams, pr: PullRequestDetail | null) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const reference = pullRequestTarget(params);
  const supported = Boolean(pr?.capabilities.viewedFiles);
  const requiresAccount = pr?.provider === "github" && pr.capabilities.viewedFiles === "host";
  const identity = useEnvironmentQuery(
    requiresAccount ? composerPullRequests.routingIdentity(reference) : null,
  );
  const viewer = identity.isSuccess && !identity.isPending ? identity.data : null;
  const target = { ...reference, input: withPullRequestViewer(reference.input, viewer) };
  const accountReady = !requiresAccount || viewer !== null;
  const scopeKey = filesViewedReadsKey(target);
  const permission = useAtomValue(
    composerPullRequests.setFilesViewed.permissionAtom(target.environmentId),
  );
  const connected = usePullRequestConnected(params.environmentId);
  const allowed = connected && permission && accountReady;
  const query = useEnvironmentQuery(
    supported && accountReady ? composerPullRequests.filesViewed(target) : null,
  );
  const { refresh } = query;
  const headSha = pr?.headSha;
  const previousHead = useRef(headSha);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pushed revision changes the host's viewed-file states
  useEffect(() => {
    if (
      previousHead.current !== undefined &&
      headSha !== undefined &&
      previousHead.current !== headSha
    )
      refresh();
    previousHead.current = headSha;
  }, [headSha, refresh]);
  const readsAtom = filesViewedReadsFamily(scopeKey);
  const reads = useAtomValue(readsAtom);
  const write = useAtomCommand(composerPullRequests.setFilesViewed, { reportFailure: false });
  const [state, setState] = useState<ViewedState>({ key: scopeKey, presses: {}, error: null });
  // A failed write clears its optimistic value, but its file stays in the current list.
  const [marked, setMarked] = useState({ key: scopeKey, paths: new Set<string>() });
  const markedPaths = marked.key === scopeKey ? marked.paths : null;
  const presses = accountReady && state.key === scopeKey ? state.presses : {};
  const error = accountReady && state.key === scopeKey ? state.error : null;
  const overlay = viewedOverlay(presses, reads);
  const update = (change: (current: ViewedState) => ViewedState) =>
    setState((current) =>
      change(current.key === scopeKey ? current : { key: scopeKey, presses: {}, error: null }),
    );
  const serverViewed = (path: string) =>
    query.data?.files.some((file) => file.path === path && file.state === "viewed") ?? false;
  const isViewed = (path: string) => overlay[path] ?? serverViewed(path);
  const toggle = async (path: string) => {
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
    const { legacyViewerId: _legacyViewerId, ...writeReference } = target.input;
    const response = await write({
      ...target,
      input: { ...writeReference, files: [{ path, viewed }] },
    });
    // A read completed by the time the write lands may predate it; the next one carries it.
    const readsAtWrite = registry.get(readsAtom);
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
