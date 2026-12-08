import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueDetail, IssueRef } from "@t3tools/contracts";
import {
  addIssueBlocker,
  appendIssuePlanItem,
  buildIssueDependencyGraph,
  formatBlockerRef,
  ISSUE_WORKFLOW_STAGES,
  labelsForWorkflowStage,
  parseIssuePlan,
  removeIssueBlocker,
  resolveIssueWorkflowStage,
  toggleIssuePlanCheckbox,
  unresolvedOpenQuestions,
  WORKFLOW_STAGE_LABELS,
  wouldCreateDependencyCycle,
  type IssueWorkflowStage,
} from "@t3tools/shared/issuePlanning";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleHelpIcon,
  LinkIcon,
  ListChecksIcon,
  MessageSquarePlusIcon,
  PlayIcon,
  PlusIcon,
  SplitIcon,
  XIcon,
} from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { PullRequestMetaRow, PullRequestSection } from "../pullRequest/PullRequestSummaryTab";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { boardEntryId } from "./IssueBoardView";
import { buildIssueThreadPrompt, issueStagePresentation } from "./issueWorkflowPresentation";

function pickStateForCategory(detail: IssueDetail, category: "open" | "closed"): string | null {
  if (category === "closed") {
    const completed = detail.states.find(
      (state) => state.category === "closed" && state.closeReason === "completed",
    );
    if (completed) return completed.name;
  }
  return detail.states.find((state) => state.category === category)?.name ?? null;
}

export function IssueWorkflowControls({
  environmentId,
  reference,
  detail,
  canLabel,
  canSetState,
  onStartThread,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef;
  detail: IssueDetail;
  canLabel: boolean;
  canSetState: boolean;
  onStartThread?: ((prompt: string) => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const setState = useAtomCommand(issueEnvironment.setState, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  const parsed = parseIssuePlan(detail.body);
  const currentStage = resolveIssueWorkflowStage({
    state: detail.state,
    labels: detail.labels,
    plan: parsed.summary,
  });
  const stageMeta = issueStagePresentation(currentStage, resolve);
  const unresolvedCount = unresolvedOpenQuestions(parsed.summary);
  const needsDiscussion =
    currentStage === "idea" || currentStage === "discussing" || unresolvedCount > 0;

  const canMoveTo = (target: IssueWorkflowStage): boolean => {
    if (target === currentStage) return false;
    if (target === "done") return canSetState && pickStateForCategory(detail, "closed") !== null;
    if (detail.state.category === "closed") {
      return canSetState && canLabel && pickStateForCategory(detail, "open") !== null;
    }
    return canLabel;
  };

  const changeStage = async (target: IssueWorkflowStage) => {
    if (busy || !canMoveTo(target)) return;
    setBusy(true);

    if (target === "done") {
      const closeState = pickStateForCategory(detail, "closed");
      if (closeState === null) {
        setBusy(false);
        return;
      }
      const result = await setState({ environmentId, input: { ...reference, state: closeState } });
      setBusy(false);
      if (result._tag === "Failure") {
        toastManager.add({
          type: "error",
          title: m(msg("Could not update workflow stage")),
          description: readableFailure(
            squashAtomCommandFailure(result),
            m(msg("The tracker refused it.")),
          ),
        });
        return;
      }
      refreshIssueLists(environmentId);
      return;
    }

    if (detail.state.category === "closed") {
      const openState = pickStateForCategory(detail, "open");
      if (openState === null) {
        setBusy(false);
        return;
      }
      const reopened = await setState({ environmentId, input: { ...reference, state: openState } });
      if (reopened._tag === "Failure") {
        setBusy(false);
        toastManager.add({
          type: "error",
          title: m(msg("Could not reopen the issue")),
          description: readableFailure(
            squashAtomCommandFailure(reopened),
            m(msg("The tracker refused it.")),
          ),
        });
        return;
      }
    }

    const nextLabels = labelsForWorkflowStage(
      detail.labels.map((label) => label.name),
      target,
    );
    const updated = await update({ environmentId, input: { ...reference, labels: nextLabels } });
    setBusy(false);
    if (updated._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not update workflow stage")),
        description: readableFailure(
          squashAtomCommandFailure(updated),
          m(msg("The tracker refused it.")),
        ),
      });
      return;
    }
    refreshIssueLists(environmentId);
  };

  return (
    <PullRequestMetaRow
      icon={<stageMeta.Icon aria-hidden className={cn("size-3.5", stageMeta.toneClassName)} />}
      label={gt`Stage`}
    >
      <div className="flex flex-wrap items-center gap-2">
        {canLabel || canSetState ? (
          <Menu>
            <MenuTrigger
              render={
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  aria-label={gt`Workflow stage: ${{ stage: stageMeta.label }}`}
                />
              }
            >
              <stageMeta.Icon aria-hidden className={cn("size-3.5", stageMeta.toneClassName)} />
              <span>{stageMeta.label}</span>
              <ChevronDownIcon aria-hidden className="size-3 opacity-70" />
            </MenuTrigger>
            <MenuPopup align="start">
              {ISSUE_WORKFLOW_STAGES.map((stage) => {
                const candidate = issueStagePresentation(stage, resolve);
                const isCurrent = stage === currentStage;
                return (
                  <MenuItem
                    key={stage}
                    disabled={isCurrent || !canMoveTo(stage)}
                    onClick={() => void changeStage(stage)}
                  >
                    <candidate.Icon
                      aria-hidden
                      className={cn("size-3.5 shrink-0", candidate.toneClassName)}
                    />
                    <span className="min-w-0 flex-1">{candidate.label}</span>
                    {isCurrent ? <CheckIcon aria-hidden className="size-3.5 shrink-0" /> : null}
                  </MenuItem>
                );
              })}
            </MenuPopup>
          </Menu>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium">
            <stageMeta.Icon aria-hidden className={cn("size-3.5", stageMeta.toneClassName)} />
            <span>{stageMeta.label}</span>
          </span>
        )}

        {onStartThread ? (
          <Button
            size="xs"
            variant={needsDiscussion ? "outline" : "secondary"}
            onClick={() => onStartThread(buildIssueThreadPrompt(detail))}
          >
            {needsDiscussion ? (
              <>
                <MessageSquarePlusIcon aria-hidden className="size-3.5" />
                <T>Discuss in thread</T>
              </>
            ) : (
              <>
                <PlayIcon aria-hidden className="size-3.5" />
                <T>Work in thread</T>
              </>
            )}
          </Button>
        ) : null}
      </div>
    </PullRequestMetaRow>
  );
}

export function IssuePlanningSection({
  environmentId,
  reference,
  detail,
  scrollKey,
  canEdit,
  canCreate,
  boardEntries = [],
  onSelectIssue,
}: {
  environmentId: EnvironmentId;
  reference: IssueRef;
  detail: IssueDetail;
  scrollKey: string | null;
  canEdit: boolean;
  canCreate: boolean;
  boardEntries?: ReadonlyArray<EnvironmentIssueEntry> | undefined;
  onSelectIssue?: ((reference: IssueRef & { readonly url: string }) => void) | undefined;
}) {
  const gt = useGT();
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const create = useAtomCommand(issueEnvironment.create, { reportFailure: false });

  const [questionDraft, setQuestionDraft] = useState("");
  const [taskDraft, setTaskDraft] = useState("");
  const [savingBody, setSavingBody] = useState(false);
  const [splittingLine, setSplittingLine] = useState<number | null>(null);

  const parsed = parseIssuePlan(detail.body);
  const unresolvedCount = unresolvedOpenQuestions(parsed.summary);
  const hasAnyPlan =
    parsed.openQuestions.length > 0 || parsed.tasks.length > 0 || parsed.dependencies.length > 0;

  const currentId = boardEntryId({
    environmentId,
    projectId: reference.projectId,
    host: reference.host ?? detail.host,
    scope: detail.scope,
    key: detail.key,
  });

  const graph = buildIssueDependencyGraph(
    boardEntries.map((entry) => ({
      id: boardEntryId(entry),
      scope: entry.scope,
      key: entry.key,
      displayKey: entry.displayKey,
      state: entry.state,
      labels: entry.labels,
      plan: entry.plan,
    })),
  );
  const entryById = new Map(boardEntries.map((entry) => [boardEntryId(entry), entry] as const));
  const downstreamEntries = graph.edges
    .filter((edge) => edge.from === currentId)
    .flatMap((edge) => {
      const target = entryById.get(edge.to);
      return target ? [target] : [];
    });

  const existingBlockerIds = new Set(
    graph.edges.filter((edge) => edge.to === currentId).map((edge) => edge.from),
  );
  const addableBlockers = boardEntries.filter((candidate) => {
    if (candidate.environmentId !== environmentId) return false;
    const candidateId = boardEntryId(candidate);
    if (candidateId === currentId || existingBlockerIds.has(candidateId)) return false;
    return !wouldCreateDependencyCycle(graph, candidateId, currentId);
  });

  if (!canEdit && !hasAnyPlan && downstreamEntries.length === 0) return null;

  const writeBody = async (nextBody: string, errorTitle: string) => {
    if (savingBody || nextBody === detail.body) return false;
    setSavingBody(true);
    const result = await update({ environmentId, input: { ...reference, body: nextBody } });
    setSavingBody(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: errorTitle,
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The tracker refused it.")),
        ),
      });
      return false;
    }
    refreshIssueLists(environmentId);
    return true;
  };

  const handleToggle = (lineIndex: number) => {
    if (!canEdit || savingBody) return;
    const next = toggleIssuePlanCheckbox(detail.body, lineIndex);
    void writeBody(next, m(msg("Could not update checklist")));
  };

  const handleAddQuestion = async () => {
    const clean = questionDraft.trim();
    if (!canEdit || clean.length === 0 || savingBody) return;
    const next = appendIssuePlanItem(detail.body, "question", clean);
    const ok = await writeBody(next, m(msg("Could not add open question")));
    if (ok) setQuestionDraft("");
  };

  const handleAddTask = async () => {
    const clean = taskDraft.trim();
    if (!canEdit || clean.length === 0 || savingBody) return;
    const next = appendIssuePlanItem(detail.body, "task", clean);
    const ok = await writeBody(next, m(msg("Could not add task")));
    if (ok) setTaskDraft("");
  };

  const handleSplitTask = async (lineIndex: number, text: string) => {
    if (!canCreate || !canEdit || splittingLine !== null || savingBody) return;
    setSplittingLine(lineIndex);
    const created = await create({
      environmentId,
      input: {
        projectId: reference.projectId,
        tracker: reference.tracker,
        ...(reference.host === undefined ? {} : { host: reference.host }),
        scope: detail.scope,
        title: text,
        body: `Split from ${detail.displayKey} (${detail.url})`,
        labels: [WORKFLOW_STAGE_LABELS.ready],
        assignees: [],
      },
    });
    if (created._tag === "Failure") {
      setSplittingLine(null);
      toastManager.add({
        type: "error",
        title: m(msg("Could not split task into an issue")),
        description: readableFailure(
          squashAtomCommandFailure(created),
          m(msg("The tracker refused it.")),
        ),
      });
      return;
    }
    const lines = detail.body.split(/\r?\n/);
    const existingLine = lines[lineIndex];
    if (existingLine !== undefined && !existingLine.includes(created.value.displayKey)) {
      lines[lineIndex] = `${existingLine} (${created.value.displayKey})`;
      const eol = detail.body.includes("\r\n") ? "\r\n" : "\n";
      await update({ environmentId, input: { ...reference, body: lines.join(eol) } });
    }
    setSplittingLine(null);
    refreshIssueLists(environmentId);
    toastManager.add({
      type: "success",
      title: m(msg`Created ${{ key: created.value.displayKey }}`),
      description: text,
    });
  };

  const findEntryForRef = (rawRef: string): EnvironmentIssueEntry | undefined => {
    const trimmed = rawRef.trim();
    const scopedMatch = /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)#(\d+)$/.exec(trimmed);
    if (scopedMatch) {
      const scope = (scopedMatch[1] ?? "").toLowerCase();
      const key = scopedMatch[2] ?? "";
      return boardEntries.find((entry) => entry.scope.toLowerCase() === scope && entry.key === key);
    }
    const shortMatch = /^#(\d+)$/.exec(trimmed);
    if (shortMatch) {
      const key = shortMatch[1] ?? "";
      return boardEntries.find(
        (entry) => entry.scope.toLowerCase() === detail.scope.toLowerCase() && entry.key === key,
      );
    }
    return boardEntries.find((entry) => entry.displayKey.toLowerCase() === trimmed.toLowerCase());
  };

  return (
    <PullRequestSection
      key={`planning:${detail.url}`}
      openKey={`${scrollKey}:planning`}
      title={gt`Plan & dependencies`}
      keepMounted
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <CircleHelpIcon aria-hidden className="size-3.5 text-warning" />
              <T>Open questions</T>
            </span>
            {parsed.openQuestions.length > 0 ? (
              unresolvedCount > 0 ? (
                <Badge variant="warning" size="sm">
                  {gt`${{ count: unresolvedCount }} unresolved`}
                </Badge>
              ) : (
                <Badge variant="success" size="sm">
                  <T>All clarified</T>
                </Badge>
              )
            ) : null}
          </div>

          {parsed.openQuestions.length > 0 ? (
            <ul className="flex flex-col gap-1.5">
              {parsed.openQuestions.map((item) => (
                <li
                  key={item.lineIndex}
                  className={cn(
                    "flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs",
                    item.checked
                      ? "border-border/50 bg-muted/20 text-muted-foreground"
                      : "border-warning/35 bg-warning-surface/50 text-foreground",
                  )}
                >
                  <Checkbox
                    checked={item.checked}
                    disabled={!canEdit || savingBody}
                    aria-label={item.text}
                    onCheckedChange={() => handleToggle(item.lineIndex)}
                  />
                  <span
                    className={cn(
                      "min-w-0 flex-1 break-words leading-relaxed",
                      item.checked && "line-through opacity-75",
                    )}
                  >
                    {item.text}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}

          {canEdit ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void handleAddQuestion();
              }}
            >
              <Input
                size="sm"
                placeholder={gt`Add an open question to discuss…`}
                value={questionDraft}
                disabled={savingBody}
                onChange={(event) => setQuestionDraft(event.target.value)}
              />
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={savingBody || questionDraft.trim().length === 0}
              >
                <PlusIcon aria-hidden className="size-3.5" />
                <T>Add</T>
              </Button>
            </form>
          ) : null}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <ListChecksIcon aria-hidden className="size-3.5 text-primary" />
              <T>Tasks</T>
            </span>
            {parsed.tasks.length > 0 ? (
              <Badge
                variant={
                  parsed.summary.tasksDone === parsed.summary.tasksTotal ? "success" : "secondary"
                }
                size="sm"
              >
                <span className="tabular-nums">
                  {parsed.summary.tasksDone}/{parsed.summary.tasksTotal}
                </span>
              </Badge>
            ) : null}
          </div>

          {parsed.tasks.length > 0 ? (
            <ul className="flex flex-col gap-1.5">
              {parsed.tasks.map((item) => (
                <li
                  key={item.lineIndex}
                  className="group flex items-start gap-2 rounded-md border border-border/60 bg-background px-2.5 py-1.5 text-xs"
                >
                  <Checkbox
                    checked={item.checked}
                    disabled={!canEdit || savingBody}
                    aria-label={item.text}
                    onCheckedChange={() => handleToggle(item.lineIndex)}
                  />
                  <span
                    className={cn(
                      "min-w-0 flex-1 break-words leading-relaxed",
                      item.checked && "text-muted-foreground line-through",
                    )}
                  >
                    {item.text}
                  </span>
                  {canCreate && canEdit && !item.checked ? (
                    <SharedTooltipTrigger
                      render={
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Split task into separate issue`}
                          disabled={splittingLine !== null || savingBody}
                          onClick={() => void handleSplitTask(item.lineIndex, item.text)}
                        />
                      }
                      label={gt`Split into separate issue`}
                    >
                      <SplitIcon aria-hidden className="size-3" />
                    </SharedTooltipTrigger>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}

          {canEdit ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void handleAddTask();
              }}
            >
              <Input
                size="sm"
                placeholder={gt`Break down into an actionable task…`}
                value={taskDraft}
                disabled={savingBody}
                onChange={(event) => setTaskDraft(event.target.value)}
              />
              <Button
                type="submit"
                size="sm"
                variant="outline"
                disabled={savingBody || taskDraft.trim().length === 0}
              >
                <PlusIcon aria-hidden className="size-3.5" />
                <T>Add</T>
              </Button>
            </form>
          ) : null}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
              <LinkIcon aria-hidden className="size-3.5 text-muted-foreground" />
              <T>Dependencies</T>
            </span>
            {canEdit && addableBlockers.length > 0 ? (
              <Menu>
                <MenuTrigger render={<Button size="xs" variant="outline" disabled={savingBody} />}>
                  <PlusIcon aria-hidden className="size-3" />
                  <T>Add blocker</T>
                </MenuTrigger>
                <MenuPopup align="end">
                  {addableBlockers.slice(0, 25).map((candidate) => (
                    <MenuItem
                      key={boardEntryId(candidate)}
                      onClick={() => {
                        const ref = formatBlockerRef(candidate, detail.scope);
                        const next = addIssueBlocker(detail.body, ref, {
                          issueScope: detail.scope,
                        });
                        void writeBody(next, m(msg("Could not add dependency")));
                      }}
                    >
                      <span className="font-mono text-xs text-muted-foreground">
                        {candidate.displayKey}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{candidate.title}</span>
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}
          </div>

          {parsed.dependencies.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-muted-foreground">
                <T>Blocked by</T>
              </span>
              <ul className="flex flex-col gap-1">
                {parsed.dependencies.map((dep) => {
                  const matched = findEntryForRef(dep.ref);
                  const isClosed = matched?.state.category === "closed";
                  return (
                    <li
                      key={`${dep.lineIndex}:${dep.ref}`}
                      className="flex items-center gap-2 rounded-md border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs"
                    >
                      <span
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          isClosed ? "bg-success" : "bg-destructive",
                        )}
                      />
                      {matched && onSelectIssue ? (
                        <button
                          type="button"
                          onClick={() =>
                            onSelectIssue({
                              projectId: matched.projectId,
                              tracker: matched.tracker,
                              host: matched.host,
                              scope: matched.scope,
                              key: matched.key,
                              url: matched.url,
                            })
                          }
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:underline"
                        >
                          <span className="shrink-0 font-mono font-medium">
                            {matched.displayKey}
                          </span>
                          <span className="min-w-0 flex-1 truncate">{matched.title}</span>
                        </button>
                      ) : (
                        <span className="min-w-0 flex-1 truncate">
                          <span className="font-mono font-medium">{dep.ref}</span>
                          {dep.reason ? (
                            <span className="text-muted-foreground"> ({dep.reason})</span>
                          ) : null}
                        </span>
                      )}
                      {canEdit ? (
                        <button
                          type="button"
                          aria-label={gt`Remove dependency ${{ ref: dep.ref }}`}
                          disabled={savingBody}
                          className="shrink-0 text-muted-foreground hover:text-foreground"
                          onClick={() => {
                            const next = removeIssueBlocker(detail.body, dep.ref, detail.scope);
                            void writeBody(next, m(msg("Could not remove dependency")));
                          }}
                        >
                          <XIcon aria-hidden className="size-3.5" />
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>No upstream blockers.</T>
            </p>
          )}

          {downstreamEntries.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-2xs font-medium text-muted-foreground">
                <T>Blocks</T>
              </span>
              <div className="flex flex-wrap gap-1.5">
                {downstreamEntries.map((target) => (
                  <button
                    key={boardEntryId(target)}
                    type="button"
                    onClick={() =>
                      onSelectIssue?.({
                        projectId: target.projectId,
                        tracker: target.tracker,
                        host: target.host,
                        scope: target.scope,
                        key: target.key,
                        url: target.url,
                      })
                    }
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 bg-background px-2 py-1 text-xs hover:bg-accent/50"
                  >
                    <ArrowUpRightIcon
                      aria-hidden
                      className="size-3 shrink-0 text-muted-foreground"
                    />
                    <span className="shrink-0 font-mono font-medium">{target.displayKey}</span>
                    <span className="max-w-44 truncate text-muted-foreground">{target.title}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </PullRequestSection>
  );
}
