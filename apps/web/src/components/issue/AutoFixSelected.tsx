import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ISSUE_AUTO_FIX_DEFAULTS } from "@t3tools/contracts/issueAutoFix";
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
  const [autoMergeOnCiPass, setMerge] = useState<boolean>(
    ISSUE_AUTO_FIX_DEFAULTS.workflow.autoMergeOnCiPass,
  );
  const [deleteWorktreeOnMerge, setCleanup] = useState<boolean>(
    ISSUE_AUTO_FIX_DEFAULTS.workflow.deleteWorktreeOnMerge,
  );
  const ids = [...new Set(issues.map((issue) => issue.environmentId))];
  const allowed = useAtomValue(permissions(environmentIdsKey(ids)));
  const enqueue = useAtomCommand(issueAutoFixCommands.enqueueIssues);
  if (!ids.length || !ids.every((id, index) => supported.includes(id) && allowed[index]))
    return null;
  const start = async () => {
    if (pending) return;
    setOpen(false);
    onPending(true);
    let queued = 0;
    let duplicates = 0;
    let failed = 0;
    const errors: string[] = [];
    const groups = Map.groupBy(issues, (item) =>
      JSON.stringify([item.environmentId, item.projectId, item.host, item.tracker, item.scope]),
    );
    for (const group of groups.values()) {
      const { environmentId, projectId, scope, projectTitle } = group[0]!;
      for (let offset = 0; offset < group.length; offset += 100) {
        const result = await enqueue({
          environmentId,
          input: {
            projectId,
            issueKeys: group.slice(offset, offset + 100).map((issue) => issue.key),
            skipDebounce: true,
            options: { scope, workflow: { autoMergeOnCiPass, deleteWorktreeOnMerge } },
          },
        });
        if (result._tag === "Failure") {
          errors.push(
            gt`${{ projectTitle }} · ${{ message: atomCommandFailureMessage(result, resolve) }}`,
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
  };
  const closed = issues.some((issue) => issue.state.category !== "open");
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="sm" variant="outline" disabled={pending} />}>
        <BotIcon />
        {gt`Auto-Fix selected`}
      </PopoverTrigger>
      <PopoverPopup width="md" align="end">
        <div className="grid gap-3">
          <PopoverTitle>{gt`Auto-Fix selected`}</PopoverTitle>
          {closed ? (
            <p className="text-sm text-muted-foreground">{gt`Select only open issues to start Auto-Fix.`}</p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">{gt`Start one worktree per issue with project defaults. Skip debounce and check for duplicates.`}</p>
              <Label>
                <Switch size="sm" checked={autoMergeOnCiPass} onCheckedChange={setMerge} />
                {gt`Auto-merge on CI pass`}
              </Label>
              <Label>
                <Switch size="sm" checked={deleteWorktreeOnMerge} onCheckedChange={setCleanup} />
                {gt`Delete worktree after merge`}
              </Label>
              <Button
                size="sm"
                disabled={pending}
                onClick={() => void start()}
              >{gt`Start Auto-Fix (${{ count: issues.length }})`}</Button>
            </>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
