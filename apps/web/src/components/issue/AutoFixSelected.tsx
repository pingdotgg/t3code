import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  autoFixLaunchOptions,
  autoFixTarget,
  queuedAutoFixOptions,
  type AutoFixLaunchOptions,
} from "@t3tools/client-runtime/issueAutoFix";
import { useProjects } from "~/state/entities";
import { AutoFixModel, DeviceOptions, ExecutionOptions } from "../settings/IssueAutoFixRuleDialog";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { useState } from "react";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { issueAutoFixCommands } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";

const permissions = environmentAtomList("issue-auto-fix-selection", (id) =>
  issueAutoFixCommands.enqueueIssues.permissionAtom(id),
);

export function AutoFixSelected({
  issues,
  supported,
  pending,
  onPending,
  onDone,
}: {
  issues: readonly EnvironmentIssueEntry[];
  supported: readonly EnvironmentId[];
  pending: boolean;
  onPending: (pending: boolean) => void;
  onDone: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState(() => autoFixLaunchOptions());
  const projects = useProjects();
  const { workflow } = options;
  const change = (patch: Partial<AutoFixLaunchOptions>) => setOptions({ ...options, ...patch });
  const flow = (patch: Partial<typeof workflow>) => change({ workflow: { ...workflow, ...patch } });
  const ids = [...new Set(issues.map((issue) => issue.environmentId))];
  const allowed = useAtomValue(permissions(environmentIdsKey(supported)));
  const available = supported.filter((_, index) => allowed[index]);
  const enqueue = useAtomCommand(issueAutoFixCommands.enqueueIssues);
  if (!ids.length || !ids.every((id) => available.includes(id))) return null;
  const first = issues[0]!;
  const target = autoFixTarget(first, options, projects, available);
  const start = async () => {
    if (pending) return;
    setOpen(false);
    onPending(true);
    const unconfirmed = gt`Check recent runs before retrying. The server did not confirm the request.`;
    try {
      let queued = 0;
      let duplicates = 0;
      let failed = 0;
      const errors: string[] = [];
      const groups = Map.groupBy(issues, (item) =>
        JSON.stringify([item.environmentId, item.projectId, item.host, item.tracker, item.scope]),
      );
      for (const group of groups.values()) {
        const { scope, projectTitle } = group[0]!;
        const destination = autoFixTarget(group[0]!, options, projects, available);
        if (!destination) {
          errors.push(gt`No matching project on an available device for ${{ projectTitle }}.`);
          continue;
        }
        const { environmentId, projectId } = destination;
        for (let offset = 0; offset < group.length; offset += 100) {
          const signal = AbortSignal.timeout(45_000);
          const result = await enqueue(
            {
              environmentId,
              input: {
                projectId,
                issueKeys: group.slice(offset, offset + 100).map((issue) => issue.key),
                options: queuedAutoFixOptions(options, scope),
              },
            },
            { signal },
          );
          if (result._tag === "Failure") {
            errors.push(
              signal.aborted
                ? unconfirmed
                : gt`${{ projectTitle }} · ${{ message: atomCommandFailureMessage(result, resolve) }}`,
            );
            continue;
          }
          for (const run of result.value.runs) {
            if (run.status === "duplicate") duplicates++;
            else if (run.status === "failed" || run.status === "cancelled") failed++;
            else queued++;
          }
        }
      }
      const hasErrors = errors.length > 0 || failed > 0;
      if (hasErrors) onPending(false);
      else onDone();
      toastManager.add({
        type: hasErrors ? "error" : "success",
        title: gt`Auto-Fix · ${{ queued }} queued · ${{ duplicates }} duplicates`,
        description: [failed ? gt`${{ failed }} failed or cancelled` : "", ...errors]
          .filter(Boolean)
          .join("\n"),
        actionProps: {
          children: gt`View runs`,
          onClick: () => void navigate({ to: "/settings/scheduled-tasks", hash: "issue-autofix" }),
        },
      });
    } catch {
      onPending(false);
      toastManager.add({
        type: "error",
        title: unconfirmed,
        actionProps: {
          children: gt`View runs`,
          onClick: () => void navigate({ to: "/settings/scheduled-tasks", hash: "issue-autofix" }),
        },
      });
    }
  };
  const closed = issues.some((issue) => issue.state.category !== "open");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="sm" variant="outline" disabled={pending} />}>
        <BotIcon />
        {gt`Auto-Fix selected`}
      </PopoverTrigger>
      <PopoverPopup width="lg" align="end">
        <div className="grid max-h-[75dvh] gap-3 overflow-y-auto">
          <PopoverTitle>{gt`Auto-Fix selected`}</PopoverTitle>
          {closed ? (
            <p className="text-sm text-muted-foreground">{gt`Select only open issues to start Auto-Fix.`}</p>
          ) : (
            <>
              <DeviceOptions
                quick
                environmentId={first.environmentId}
                options={options}
                change={change}
              />
              {target ? (
                <AutoFixModel {...target} options={options} change={change} />
              ) : (
                <p className="text-xs text-warning-foreground">{gt`Choose a device with the same repository and permission to start fixes.`}</p>
              )}
              <ExecutionOptions workflow={workflow} change={flow} />
              <Label>
                <Switch
                  size="sm"
                  checked={workflow.openPr}
                  onCheckedChange={(openPr) => flow({ openPr })}
                />
                {gt`Open a pull request`}
              </Label>
              {workflow.openPr && !workflow.yoloMode && (
                <>
                  <Label>
                    <Switch
                      size="sm"
                      checked={workflow.autoMergeOnCiPass}
                      onCheckedChange={(autoMergeOnCiPass) => flow({ autoMergeOnCiPass })}
                    />
                    {gt`Auto-merge on CI pass`}
                  </Label>
                  <Label>
                    <Switch
                      size="sm"
                      checked={workflow.deleteWorktreeOnMerge}
                      onCheckedChange={(deleteWorktreeOnMerge) => flow({ deleteWorktreeOnMerge })}
                    />
                    {gt`Delete worktree after merge`}
                  </Label>
                </>
              )}
              <Button
                size="sm"
                disabled={pending || !target}
                onClick={() => void start()}
              >{gt`Start Auto-Fix (${{ count: issues.length }})`}</Button>
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
