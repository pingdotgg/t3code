import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  DatabaseIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  KeyRoundIcon,
  PanelRightIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerCogIcon,
} from "lucide-react";

import { openUrlInPreview } from "../../browser/openFileInPreview";
import { isPreviewAvailableFor } from "../../browser/previewRuntime";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useRightPanelStore } from "../../rightPanelStore";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import { labservantPaletteActions, type LabServantPaletteAction } from "./labservantPage.logic";
import {
  labservantAct,
  useLabServantEnvironmentIds,
  useLabServantSnapshot,
  useLabServantTargetForProject,
} from "./labservantState";
import { openLabServantUrl, reportLabServantFailure } from "./labservantUi";

const NO_ENVIRONMENT = "" as EnvironmentId;

/** LabServant's palette entries: the page, a new environment, and the active environment thread's actions. */
export function useLabServantPaletteItems(input: {
  readonly activeThread: {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly projectId: ProjectId;
  } | null;
}): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const navigate = useNavigate();
  const enabledIds = useLabServantEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const pageEnvironmentId =
    primaryEnvironmentId !== null && enabledIds.includes(primaryEnvironmentId)
      ? primaryEnvironmentId
      : (enabledIds[0] ?? null);
  const page = useLabServantSnapshot(pageEnvironmentId).data ?? null;
  const canAct = useAtomValue(labservantAct.permissionAtom(pageEnvironmentId ?? NO_ENVIRONMENT));
  const projects = useProjects();
  const thread = input.activeThread;
  const threadEnvironmentId =
    thread !== null && enabledIds.includes(thread.environmentId) ? thread.environmentId : null;
  const workspaceRoot =
    thread === null
      ? null
      : (projects.find(
          (project) =>
            project.environmentId === thread.environmentId && project.id === thread.projectId,
        )?.workspaceRoot ?? null);
  const target = useLabServantTargetForProject(threadEnvironmentId, workspaceRoot);
  // The whole snapshot only in a thread that is a LabServant checkout, for its actions.
  const threadLive =
    useLabServantSnapshot(target === null ? null : threadEnvironmentId).data ?? null;
  const canActThread = useAtomValue(
    labservantAct.permissionAtom(threadEnvironmentId ?? NO_ENVIRONMENT),
  );
  const act = useAtomCommand(labservantAct, { reportFailure: false });
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });

  const actions = labservantPaletteActions({
    reachable: enabledIds.length > 0,
    canAct,
    snapshot: page?.enabled === true ? page : null,
    thread:
      thread !== null && threadEnvironmentId !== null && target !== null && threadLive?.enabled
        ? {
            target,
            snapshot: threadLive,
            canAct: canActThread,
            canShowPanel: true,
          }
        : null,
  });
  const environment =
    threadLive?.enabled === true
      ? threadLive.environments.find((candidate) => candidate.id === target)
      : undefined;
  // In a thread a site opens in its browser panel, as the panel's own Open site does.
  const openInThread = async (url: string) => {
    if (thread === null || !isPreviewAvailableFor(thread.environmentId)) {
      return openLabServantUrl(url);
    }
    const result = await openUrlInPreview({
      threadRef: scopeThreadRef(thread.environmentId, thread.id),
      url,
      openPreview,
    });
    reportLabServantFailure(gt("Could not open the site"), result);
  };
  const runInThread = async (
    title: string,
    action: Parameters<typeof act>[0]["input"],
  ): Promise<void> => {
    if (threadEnvironmentId === null) return;
    const result = await act({ environmentId: threadEnvironmentId, input: action });
    reportLabServantFailure(title, result);
  };

  const items: Record<LabServantPaletteAction, () => CommandPaletteActionItem | null> = {
    open: () => ({
      kind: "action",
      value: "action:labservant",
      searchTerms: ["labservant", "environments", "ls manager", "herd", "jobs"],
      title: gt("Open LabServant"),
      icon: <ServerCogIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({ to: "/labservant" });
      },
    }),
    new: () =>
      pageEnvironmentId === null
        ? null
        : {
            kind: "action",
            value: "action:labservant-new",
            searchTerms: ["labservant", "new environment", "create", "city", "clone"],
            title: gt("New LabServant environment"),
            icon: <PlusIcon className={ITEM_ICON_CLASS} />,
            run: async () => {
              await navigate({
                to: "/labservant",
                search: { env: pageEnvironmentId, create: true },
              });
            },
          },
    "update-source": () =>
      pageEnvironmentId === null
        ? null
        : {
            kind: "action",
            value: "action:labservant-update-source",
            searchTerms: ["labservant", "update source", "pull", "master", "fast-forward"],
            title: gt("Update LabServant source"),
            icon: <RefreshCwIcon className={ITEM_ICON_CLASS} />,
            run: async () => {
              const result = await act({
                environmentId: pageEnvironmentId,
                input: { _tag: "source.update" },
              });
              reportLabServantFailure(gt("Could not update the source"), result);
              if (result._tag === "Success" && result.value._tag === "job") {
                await navigate({
                  to: "/labservant",
                  search: { env: pageEnvironmentId, view: "jobs", job: result.value.job.id },
                });
              }
            },
          },
    "show-panel": () =>
      thread === null
        ? null
        : {
            kind: "action",
            value: "action:labservant-panel",
            searchTerms: ["labservant", "panel", "health", "git", "logs"],
            title: gt("Show LabServant panel"),
            icon: <PanelRightIcon className={ITEM_ICON_CLASS} />,
            run: async () => {
              useRightPanelStore
                .getState()
                .open(scopeThreadRef(thread.environmentId, thread.id), "labservant");
            },
          },
    "back-to-master": () =>
      target === null
        ? null
        : {
            kind: "action",
            value: "action:labservant-back-to-master",
            searchTerms: ["labservant", "back to master", "git", "checkout master"],
            title: gt("Back to master"),
            icon: <GitBranchIcon className={ITEM_ICON_CLASS} />,
            run: () =>
              runInThread(gt("Could not go back to master"), {
                _tag: "git",
                environmentId: target,
                op: "master",
              }),
          },
    migrate: () =>
      target === null
        ? null
        : {
            kind: "action",
            value: "action:labservant-migrate",
            searchTerms: ["labservant", "run migrations", "migrate", "artisan", "database"],
            title: gt("Run migrations"),
            icon: <DatabaseIcon className={ITEM_ICON_CLASS} />,
            run: () =>
              runInThread(gt("Could not run migrations"), {
                _tag: "environment.routine",
                target,
                routine: "migrate",
              }),
          },
    "open-site": () =>
      environment?.siteUrl == null
        ? null
        : {
            kind: "action",
            value: "action:labservant-open-site",
            searchTerms: ["labservant", "open site", "browser", "herd", "url"],
            title: gt("Open site"),
            icon: <ExternalLinkIcon className={ITEM_ICON_CLASS} />,
            run: () => openInThread(environment.siteUrl!),
          },
    "login-link": () =>
      target === null || threadEnvironmentId === null
        ? null
        : {
            kind: "action",
            value: "action:labservant-login-link",
            searchTerms: ["labservant", "login link", "sign in", "admin", "magic link"],
            title: gt("Open login link"),
            icon: <KeyRoundIcon className={ITEM_ICON_CLASS} />,
            run: async () => {
              const result = await act({
                environmentId: threadEnvironmentId,
                input: { _tag: "loginLink", environmentId: target },
              });
              reportLabServantFailure(gt("Could not create a login link"), result);
              if (result._tag === "Success" && result.value._tag === "url") {
                await openInThread(result.value.url);
              }
            },
          },
  };
  return actions.flatMap((action) => items[action]() ?? []);
}
