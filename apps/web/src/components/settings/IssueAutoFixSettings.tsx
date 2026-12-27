import { issueAutoFixDevices } from "@t3tools/contracts/issueAutoFix";
import { useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueAutoFixMatchesResult,
  IssueAutoFixRule,
  IssueAutoFixRun,
} from "@t3tools/contracts/issueAutoFix";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react";
import {
  BotIcon,
  LayersIcon,
  MonitorIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  ScanSearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useRef, useState } from "react";
import { requestConfirmDialog } from "~/confirmDialog";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useProjects } from "~/state/entities";
import { issueAutoFixCommands } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { IssueAutoFixRuleDialog, MatchPreview } from "./IssueAutoFixRuleDialog";
import { IssueAutoFixRunsList } from "./IssueAutoFixRunsList";
import { SettingsGroup } from "./SettingsGroup";
import { useSettingsScope } from "./SettingsScopeContext";
import { matchesScheduledTaskScope } from "./scheduledTasksSettings.logic";
import { SettingsSection } from "./settingsLayout";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import { useSearchableSetting } from "./settingsSearch";

export function IssueAutoFixSettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const supported = connectedEnvironments.flatMap((entry) =>
    entry.serverConfig?.environment.capabilities.issueAutoFix
      ? [{ ...entry, serverConfig: entry.serverConfig }]
      : [],
  );
  return (
    <SettingsSection
      {...setting("issue-autofix")}
      icon={<BotIcon className="size-4" />}
      variant="plain"
      description={gt`Match open issues, skip duplicates and follow each fix through review and CI.`}
    >
      {supported.length ? (
        supported.map((entry) => (
          <EnvironmentRules
            key={entry.environmentId}
            environmentId={entry.environmentId}
            settings={entry.serverConfig.settings}
            label={settingsScopeEnvironmentLabel(entry, connectedEnvironments)}
          />
        ))
      ) : (
        <p className="px-4 py-2 text-sm text-muted-foreground">{gt`Connect an environment that supports Issue Auto-Fix.`}</p>
      )}
    </SettingsSection>
  );
}

type EnvironmentProps = { environmentId: EnvironmentId; label: string; settings: ServerSettings };

function EnvironmentRules(props: EnvironmentProps) {
  const gt = useGT();
  const { scope } = useSettingsScope();
  const members =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === props.environmentId)
      : [];
  const projectId = members.length === 1 ? members[0]?.id : undefined;
  const canRead = useAtomValue(issueAutoFixCommands.listRules.permissionAtom(props.environmentId));
  const canOperate = useAtomValue(
    issueAutoFixCommands.upsertRule.permissionAtom(props.environmentId),
  );
  return canRead ? (
    <RulePanel key={projectId} {...props} projectId={projectId} canOperate={canOperate} />
  ) : (
    <p className="px-4 text-sm text-muted-foreground">{gt`You don’t have permission to view rules on ${{ device: props.label }}.`}</p>
  );
}

function RuleSummary({ rule }: { rule: IssueAutoFixRule }) {
  const gt = useGT();
  const { matcher, workflow } = rule;
  const filters = [
    ...matcher.titlePrefixes.map((prefix) => gt`Prefix ${{ prefix }}`),
    matcher.titleRegex && gt`Title /${{ pattern: matcher.titleRegex }}/`,
    matcher.bodyRegex && gt`Body /${{ pattern: matcher.bodyRegex }}/`,
    ...matcher.requiredLabels.map((label) => gt`Label ${{ label }}`),
    ...matcher.excludedLabels.map((label) => gt`Exclude ${{ label }}`),
    ...matcher.authors.map((author) => gt`Author ${{ author }}`),
  ].filter(Boolean);
  return (
    <div className="flex flex-wrap gap-1.5">
      {filters.slice(0, 6).map((filter) => (
        <Badge key={filter} variant="outline" className="max-w-full">
          <span className="truncate">{filter}</span>
        </Badge>
      ))}
      {filters.length > 6 && (
        <Badge variant="outline">{gt`+${{ count: filters.length - 6 }} filters`}</Badge>
      )}
      {!filters.length && <Badge variant="warning">{gt`All open issues`}</Badge>}
      <Badge variant="secondary">{gt`${{ seconds: rule.debounceSeconds }}s debounce`}</Badge>
      {rule.modelPolicy.useProviderFallbackTiers && (
        <Badge variant="info">
          <LayersIcon />
          {gt`Provider Fallback tiers`}
        </Badge>
      )}
      {rule.modelPolicy.fallbackModelSelection && (
        <Badge variant="outline">{rule.modelPolicy.fallbackModelSelection.model}</Badge>
      )}
      {workflow.goalMode && <Badge variant="secondary">{gt`Goal mode`}</Badge>}
      {workflow.yoloMode && <Badge variant="warning">{gt`YOLO mode`}</Badge>}
      {workflow.openPr && (workflow.autoMergeOnCiPass || workflow.yoloMode) && (
        <Badge variant="success">
          <PullRequestGlyph.merged />
          {gt`Auto-merge`}
        </Badge>
      )}
      {workflow.openPr && (workflow.deleteWorktreeOnMerge || workflow.yoloMode) && (
        <Badge variant="secondary">{gt`Delete worktree after merge`}</Badge>
      )}
    </div>
  );
}

function RulePanel({
  environmentId,
  label,
  settings,
  canOperate,
  projectId,
}: EnvironmentProps & { canOperate: boolean; projectId: ProjectId | undefined }) {
  const gt = useGT();
  const resolve = useMessages();
  const { scope } = useSettingsScope();
  const allProjects = useProjects();
  const inScope = (projectId: ProjectId) =>
    matchesScheduledTaskScope(scope, environmentId, projectId);
  const projects = allProjects.filter(
    (project) => project.environmentId === environmentId && inScope(project.id),
  );
  const [data, setData] = useState<{
    rules: readonly IssueAutoFixRule[];
    runs: readonly IssueAutoFixRun[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<{ projectId: ProjectId; rule?: IssueAutoFixRule } | null>(
    null,
  );
  const [preview, setPreview] = useState<{
    rule: IssueAutoFixRule;
    result: typeof IssueAutoFixMatchesResult.Type;
  } | null>(null);
  const listRules = useAtomCommand(issueAutoFixCommands.listRules);
  const listRuns = useAtomCommand(issueAutoFixCommands.listRuns);
  const toggle = useAtomCommand(issueAutoFixCommands.setRuleEnabled);
  const trigger = useAtomCommand(issueAutoFixCommands.triggerRuleNow);
  const remove = useAtomCommand(issueAutoFixCommands.deleteRule);
  const test = useAtomCommand(issueAutoFixCommands.testMatch);
  const cancel = useAtomCommand(issueAutoFixCommands.cancelRun);
  const retry = useAtomCommand(issueAutoFixCommands.retryRun);
  const request = useRef(0);
  const refresh = async () => {
    const current = ++request.current;
    const input = projectId ? { projectId } : {};
    const [rules, runs] = await Promise.all([
      listRules({ environmentId, input }),
      listRuns({ environmentId, input: { ...input, limit: 50 } }),
    ]);
    if (current !== request.current) return;
    if (rules._tag === "Failure") {
      setError(atomCommandFailureMessage(rules, resolve));
      return;
    }
    if (runs._tag === "Failure") {
      setError(atomCommandFailureMessage(runs, resolve));
      return;
    }
    setError(null);
    setData({ rules: rules.value.rules, runs: runs.value.runs });
  };
  useLiveRefresh(() => void refresh(), { refreshOnShow: true, intervalMs: 15000 });
  const rules = data?.rules.filter((rule) => inScope(rule.projectId)) ?? [];
  const runs = data?.runs.filter((run) => inScope(run.projectId)) ?? [];
  const available = projects.filter(
    (project) => !project.archivedAt || project.id === editor?.projectId,
  );
  const ruleAction = async (
    rule: IssueAutoFixRule,
    action: "test" | "toggle" | "run" | "delete",
  ) => {
    if (busy) return;
    if (action === "delete") {
      const message = gt`Delete “${{ name: rule.name }}”? This cannot be undone.`;
      if (!(
        (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message)
      ))
        return;
    }
    setBusy(true);
    const input = { ruleId: rule.id };
    const result =
      action === "test"
        ? await test({ environmentId, input })
        : action === "toggle"
          ? await toggle({ environmentId, input: { ...input, enabled: !rule.enabled } })
          : action === "run"
            ? await trigger({ environmentId, input })
            : await remove({ environmentId, input });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        toastManager.add({
          type: "error",
          title: gt`Could not apply rule action`,
          description: atomCommandFailureMessage(result, resolve),
        });
    } else if ("matches" in result.value) {
      setPreview({ rule, result: result.value });
    } else {
      if ("runs" in result.value)
        toastManager.add({
          type: "success",
          title: gt`Queued ${{ count: result.value.runs.length }} new fixes`,
        });
      await refresh();
    }
    setBusy(false);
  };
  const runAction = async (runId: string, action: "cancel" | "retry") => {
    if (busy) return;
    setBusy(true);
    const result = await (action === "cancel" ? cancel : retry)({
      environmentId,
      input: { runId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
      toastManager.add({
        type: "error",
        title: gt`Could not update run`,
        description: atomCommandFailureMessage(result, resolve),
      });
    await refresh();
    setBusy(false);
  };
  return (
    <div className="space-y-5 pb-4">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2 px-4">
          <MonitorIcon className="size-3.5 text-muted-foreground" />
          <h3 className="min-w-0 flex-1 truncate text-sm font-medium">{label}</h3>
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Refresh rules and runs`}
            onClick={() => void refresh()}
          >
            <RefreshCwIcon />
          </Button>
          {canOperate && (
            <Button
              size="xs"
              variant="outline"
              disabled={!available.length}
              onClick={() => {
                if (available[0]) setEditor({ projectId: available[0].id });
              }}
            >
              <PlusIcon />
              {gt`New rule`}
            </Button>
          )}
        </div>
        {error && (
          <p role="alert" className="px-4 text-sm text-destructive-foreground">
            {error}
          </p>
        )}
        {!data && !error && (
          <p className="px-4 text-sm text-muted-foreground">{gt`Loading rules…`}</p>
        )}
        {data && (
          <SettingsGroup>
            {!rules.length && (
              <p className="p-4 text-sm text-muted-foreground">
                {!available.length
                  ? gt`Add a project to create an Auto-Fix rule.`
                  : gt`No Auto-Fix rules for this selection.`}
              </p>
            )}
            {rules.map((rule) => {
              const ids = issueAutoFixDevices(rule, environmentId);
              const allowed = !ids.length || ids.includes(environmentId);
              return (
                <div key={rule.id} className="space-y-2.5 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="min-w-0 truncate text-sm font-semibold">{rule.name}</h4>
                    <Badge variant="secondary" className="max-w-full">
                      <bdi className="truncate">
                        {projects.find((project) => project.id === rule.projectId)?.title ??
                          rule.projectId}
                      </bdi>
                    </Badge>
                    <Badge variant={allowed ? "outline" : "warning"}>
                      {ids.length
                        ? gt`Selected devices (${{ count: ids.length }})`
                        : gt`This device`}
                    </Badge>
                    <div className="ms-auto">
                      <Switch
                        checked={rule.enabled}
                        disabled={!canOperate || busy}
                        aria-label={gt`Enable ${{ name: rule.name }}`}
                        onCheckedChange={() => void ruleAction(rule, "toggle")}
                      />
                    </div>
                  </div>
                  <RuleSummary rule={rule} />
                  <div className="flex flex-wrap items-center gap-1">
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={busy}
                      onClick={() => void ruleAction(rule, "test")}
                    >
                      <ScanSearchIcon />
                      {gt`Test matches`}
                    </Button>
                    {canOperate && (
                      <>
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={busy || !rule.enabled || !allowed}
                          onClick={() => void ruleAction(rule, "run")}
                        >
                          <PlayIcon />
                          {gt`Run now`}
                        </Button>
                        <div className="ms-auto" />
                        <Button
                          variant="ghost-muted"
                          size="xs"
                          disabled={busy}
                          onClick={() => setEditor({ projectId: rule.projectId, rule })}
                        >
                          <PencilIcon />
                          {gt`Edit`}
                        </Button>
                        <Button
                          variant="ghost-destructive"
                          size="xs"
                          disabled={busy}
                          onClick={() => void ruleAction(rule, "delete")}
                        >
                          <Trash2Icon />
                          {gt`Delete`}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </SettingsGroup>
        )}
      </div>
      {data && (
        <IssueAutoFixRunsList
          environmentId={environmentId}
          rules={rules}
          runs={runs}
          settings={settings}
          busy={busy}
          onAction={canOperate ? runAction : undefined}
        />
      )}
      {editor && canOperate && (
        <IssueAutoFixRuleDialog
          environmentId={environmentId}
          projects={available}
          initialProjectId={editor.projectId}
          {...(editor.rule && { rule: editor.rule })}
          onClose={() => setEditor(null)}
          onSaved={() => {
            setEditor(null);
            void refresh();
          }}
        />
      )}
      {preview && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPreview(null);
          }}
        >
          <DialogPopup className="max-w-xl">
            <DialogHeader>
              <DialogTitle>{gt`Test matches for ${{ name: preview.rule.name }}`}</DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <MatchPreview
                preview={preview.result}
                matcher={preview.rule.matcher}
                environmentId={environmentId}
              />
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      )}
    </div>
  );
}
