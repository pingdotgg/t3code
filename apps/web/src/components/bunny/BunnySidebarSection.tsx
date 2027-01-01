import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useLocation, useRouter } from "@tanstack/react-router";
import { T } from "gt-react";
import { BotIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { serverEnvironment } from "../../state/server";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  collectBunnyModelOptions,
  EMPTY_PROVIDERS_ATOM,
  useBunnyCommands,
  useBunnySnapshot,
} from "./bunnyHooks";
import { BunnySettingsDialog } from "./BunnySettingsDialog";

export function BunnySidebarSection(props: {
  readonly environmentId: EnvironmentId | null;
  readonly projects: ReadonlyArray<{ readonly id: ProjectId; readonly title: string }>;
}) {
  const router = useRouter();
  const pathname = useLocation({ select: (location) => location.pathname });
  const snapshot = useBunnySnapshot(props.environmentId);
  const providers =
    useAtomValue(
      props.environmentId === null
        ? EMPTY_PROVIDERS_ATOM
        : serverEnvironment.providersValueAtom(props.environmentId),
    ) ?? [];
  const commands = useBunnyCommands();

  const [starting, setStarting] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);

  if (props.environmentId === null) return null;
  const environmentId = props.environmentId;
  const modelOptions = collectBunnyModelOptions(providers);

  const openThread = (threadId: ThreadId) => {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId }),
    });
  };

  const handleOpenBunny = async () => {
    if (snapshot?.initialized && snapshot.mainThreadId !== null) {
      openThread(snapshot.mainThreadId);
      return;
    }
    const defaultProject = props.projects[0];
    const chiefOption = modelOptions[0];
    if (!defaultProject || !chiefOption) {
      setSetupOpen(true);
      return;
    }
    const workerOption = modelOptions[1] ?? chiefOption;
    setStarting(true);
    try {
      const result = await commands.initialize({
        environmentId,
        input: {
          projectId: defaultProject.id,
          chiefModel: chiefOption.selection,
          workerModel: workerOption.selection,
          enforceAsymmetricRouting: true,
          maxConcurrentWorkers: 20,
        },
      });
      if (result._tag === "Success" && result.value.mainThreadId !== null) {
        openThread(result.value.mainThreadId);
      } else {
        setSetupOpen(true);
      }
    } finally {
      setStarting(false);
    }
  };

  const isActive =
    snapshot?.initialized === true &&
    snapshot.mainThreadId !== null &&
    pathname.endsWith(`/${snapshot.mainThreadId}`);

  const attentionCount =
    (snapshot?.inbox.filter(
      (item) =>
        item.status !== "resolved" &&
        (item.severity === "urgent_gate" || item.severity === "stall_alert"),
    ).length ?? 0) + (snapshot?.claims.filter((claim) => claim.status === "pending").length ?? 0);

  const hasRunning =
    snapshot?.tasks.some((task) => task.status === "running" || task.status === "queued") ?? false;

  return (
    <div className="mt-1 px-2">
      <button
        type="button"
        disabled={starting}
        onClick={() => void handleOpenBunny()}
        className={cn(
          "flex h-8 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium transition-colors",
          isActive
            ? "bg-sidebar-row-hover text-sidebar-foreground"
            : "text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <BotIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <span className="truncate">
            <T>Bunny</T>
          </span>
        </span>
        {attentionCount > 0 ? (
          <span className="shrink-0 rounded-full bg-warning-surface px-1.5 py-0.5 text-3xs font-medium leading-none text-warning-foreground tabular-nums">
            {attentionCount}
          </span>
        ) : hasRunning ? (
          <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden />
        ) : null}
      </button>

      {setupOpen ? (
        <BunnySettingsDialog
          open={setupOpen}
          onOpenChange={setSetupOpen}
          environmentId={environmentId}
          snapshot={snapshot}
          projects={props.projects}
          onInitialized={openThread}
        />
      ) : null}
    </div>
  );
}
