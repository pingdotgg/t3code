import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef } from "react";

import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { pullRequestEnvironment, usePullRequestHostList } from "../../state/pullRequests";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import type { EnvironmentPullRequestEntry } from "../pullRequest/pullRequestList.logic";
import { useKanbanStore } from "./kanbanStore";
import { listFeedback, newCommentsFromOthers, snapshotOf } from "./mergeRequestFeedback.logic";

const VISIBLE_INTERVAL_MS = 2 * 60_000;
/** Hidden, the app checks every fifth tick: ten minutes. */
const HIDDEN_TICKS = 5;

/**
 * Watches the user's own open merge requests and tells them, with a system notification and a
 * mark on the board, when someone else comments, approves, asks for changes or the pipeline fails.
 */
export function MergeRequestFeedbackCoordinator() {
  const gt = useGT();
  const router = useRouter();
  const projects = useProjects();
  const threads = useVisibleThreadShells();
  const environmentIds = [
    ...new Set(
      projects
        .filter((project) => project.archivedAt == null && !project.isScratch)
        .map((project) => project.environmentId),
    ),
  ];
  const list = usePullRequestHostList(
    environmentIds.map((environmentId) => ({
      environmentId,
      input: { state: "open" as const, involvement: "authored" as const, limit: 50 },
    })),
  );
  const loadActivity = useAtomQueryRunner(pullRequestEnvironment.activity, {
    reportFailure: false,
    reportDefect: false,
    refresh: true,
  });
  const running = useRef(false);

  const refresh = list.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the source control host, an external system
  useEffect(() => {
    let ticks = 0;
    const timer = window.setInterval(() => {
      ticks += 1;
      if (document.visibilityState === "visible" || ticks % HIDDEN_TICKS === 0) refresh();
    }, VISIBLE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const notify = (entry: EnvironmentPullRequestEntry, text: string) => {
    const request = {
      environmentId: entry.environmentId,
      projectId: entry.projectId,
      host: entry.host,
      repository: entry.repository,
      number: entry.number,
      headBranch: entry.headBranch,
      title: entry.title,
      url: entry.url,
    };
    useKanbanStore
      .getState()
      .addMergeRequestFeedback(entry.url, { at: new Date().toISOString(), text, request });
    const linked = threads.find((candidate) =>
      candidate.pullRequests.some((link) => link.url === entry.url),
    );
    useKanbanStore.getState().recordActivity({
      kind: text.includes(gt`Pipeline failed`) ? "failed" : "feedback",
      title: entry.title,
      text,
      request,
      url: entry.url,
      ...(linked === undefined ? {} : { threadKey: `${linked.environmentId}:${linked.id}` }),
    });
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    try {
      const notification = new Notification(entry.title, { body: text, silent: false });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        const thread = threads.find((candidate) =>
          candidate.pullRequests.some((link) => link.url === entry.url),
        );
        if (thread === undefined) {
          window.open(entry.url, "_blank", "noopener,noreferrer");
          return;
        }
        useKanbanStore.getState().clearMergeRequestFeedback([entry.url]);
        void router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: thread.environmentId, threadId: thread.id },
        });
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeListing = async (data: NonNullable<typeof list.data>) => {
    const viewers = data.viewers;
    const store = useKanbanStore.getState();
    const previous = store.authoredSnapshots;
    const next: Record<string, ReturnType<typeof snapshotOf>> = {};
    const nowIso = new Date().toISOString();
    for (const entry of data.entries) {
      const viewer = viewers[`${entry.environmentId} ${entry.host}`] ?? viewers[entry.host] ?? null;
      const seen = previous[entry.url];
      // A request seen for the first time is the baseline: nothing to tell yet.
      if (seen === undefined) {
        next[entry.url] = snapshotOf(entry, nowIso);
        continue;
      }
      if (seen.updatedAt === entry.updatedAt) {
        next[entry.url] = seen;
        continue;
      }
      const news = listFeedback(seen, entry).map((kind) =>
        kind === "approved"
          ? gt`Approved`
          : kind === "changes-requested"
            ? gt`Changes requested`
            : gt`Pipeline failed`,
      );
      let commentsSeenAt = seen.commentsSeenAt;
      const activity = await loadActivity({
        environmentId: entry.environmentId,
        input: {
          projectId: entry.projectId,
          host: entry.host,
          repository: entry.repository,
          number: entry.number,
        },
      });
      if (activity._tag === "Success") {
        const comments = newCommentsFromOthers(activity.value, viewer, seen.commentsSeenAt);
        if (comments.count > 0) {
          news.push(gt`${comments.count} new comment(s) from ${comments.authors.join(", ")}`);
          commentsSeenAt = comments.latestAt;
        }
      }
      next[entry.url] = snapshotOf(entry, commentsSeenAt);
      if (news.length > 0) notify(entry, news.join(" · "));
    }
    useKanbanStore.getState().setAuthoredSnapshots(next);
  };

  const observe = useEffectEvent(async () => {
    const data = list.data;
    if (data === null || running.current) return;
    running.current = true;
    try {
      await observeListing(data);
    } finally {
      running.current = false;
    }
  });

  const data = list.data;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- compares each fresh listing from the source control host with what was told, then notifies
  useEffect(() => {
    if (data === null) return;
    const ready = () => void observe();
    if (useKanbanStore.persist.hasHydrated()) ready();
    else return useKanbanStore.persist.onFinishHydration(ready);
    return undefined;
  }, [data]);

  return null;
}
