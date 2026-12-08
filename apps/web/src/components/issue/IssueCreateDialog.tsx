import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueScopeRef } from "@t3tools/contracts";
import {
  buildIssuePlanBody,
  formatBlockerRef,
  OPEN_ISSUE_WORKFLOW_STAGES,
  WORKFLOW_STAGE_LABELS,
  type OpenIssueWorkflowStage,
} from "@t3tools/shared/issuePlanning";
import { CheckIcon, ChevronDownIcon, LinkIcon, PlusIcon, XIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { useAtomCommand } from "~/state/use-atom-command";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { issueTrackerPresentation } from "./issuePresentation";
import type { IssueRowTarget } from "./IssueRow";
import { issueStagePresentation } from "./issueWorkflowPresentation";

export interface WritableIssueScope extends IssueScopeRef {
  readonly environmentId: EnvironmentId;
  readonly projectTitle: string;
}

function scopeOptionKey(
  scope: Pick<WritableIssueScope, "environmentId" | "projectId" | "tracker" | "host" | "scope">,
): string {
  return `${scope.environmentId}\u0000${scope.projectId}\u0000${scope.tracker}\u0000${scope.host ?? ""}\u0000${scope.scope}`;
}

export function IssueCreateDialog({
  open,
  onOpenChange,
  scopes,
  entries,
  initialStage = "idea",
  initialBlockedBy,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scopes: ReadonlyArray<WritableIssueScope>;
  entries: ReadonlyArray<EnvironmentIssueEntry>;
  initialStage?: OpenIssueWorkflowStage | undefined;
  initialBlockedBy?: EnvironmentIssueEntry | undefined;
  onCreated: (created: IssueRowTarget) => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const create = useAtomCommand(issueEnvironment.create, { reportFailure: false });

  const defaultScope =
    (initialBlockedBy
      ? scopes.find(
          (candidate) =>
            candidate.environmentId === initialBlockedBy.environmentId &&
            candidate.projectId === initialBlockedBy.projectId &&
            candidate.scope.toLowerCase() === initialBlockedBy.scope.toLowerCase(),
        )
      : undefined) ?? scopes[0];

  const [selectedScopeKey, setSelectedScopeKey] = useState<string>(() =>
    defaultScope ? scopeOptionKey(defaultScope) : "",
  );
  const [stage, setStage] = useState<OpenIssueWorkflowStage>(initialStage);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [questionDraft, setQuestionDraft] = useState("");
  const [questions, setQuestions] = useState<
    ReadonlyArray<{ readonly id: number; readonly text: string }>
  >([]);
  const [taskDraft, setTaskDraft] = useState("");
  const [tasks, setTasks] = useState<ReadonlyArray<{ readonly id: number; readonly text: string }>>(
    [],
  );
  const [nextItemId, setNextItemId] = useState(1);
  const [blockedByIds, setBlockedByIds] = useState<ReadonlyArray<string>>(() =>
    initialBlockedBy ? [entryIdentity(initialBlockedBy)] : [],
  );
  const [submitting, setSubmitting] = useState(false);

  const activeScope =
    scopes.find((candidate) => scopeOptionKey(candidate) === selectedScopeKey) ?? defaultScope;
  const activeScopePresentation = activeScope
    ? issueTrackerPresentation(activeScope.tracker)
    : null;

  const openCandidates = entries.filter(
    (entry) =>
      entry.state.category === "open" &&
      (activeScope === undefined || entry.environmentId === activeScope.environmentId),
  );

  const addQuestion = () => {
    const clean = questionDraft.trim();
    if (clean.length === 0) return;
    setQuestions((prev) => [...prev, { id: nextItemId, text: clean }]);
    setNextItemId((id) => id + 1);
    setQuestionDraft("");
    if (stage === "idea") setStage("discussing");
  };

  const addTask = () => {
    const clean = taskDraft.trim();
    if (clean.length === 0) return;
    setTasks((prev) => [...prev, { id: nextItemId, text: clean }]);
    setNextItemId((id) => id + 1);
    setTaskDraft("");
  };

  const toggleBlocker = (id: string) => {
    setBlockedByIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const submit = async () => {
    const cleanTitle = title.trim();
    if (!activeScope || cleanTitle.length === 0 || submitting) return;
    const pendingQuestions = questionDraft.trim()
      ? [...questions.map((q) => q.text), questionDraft.trim()]
      : questions.map((q) => q.text);
    const pendingTasks = taskDraft.trim()
      ? [...tasks.map((t) => t.text), taskDraft.trim()]
      : tasks.map((t) => t.text);
    const blockedRefs = blockedByIds.flatMap((id) => {
      const match = entries.find((entry) => entryIdentity(entry) === id);
      return match ? [formatBlockerRef(match, activeScope.scope)] : [];
    });
    const effectiveStage = stage === "idea" && pendingQuestions.length > 0 ? "discussing" : stage;
    const body = buildIssuePlanBody({
      description,
      openQuestions: pendingQuestions,
      tasks: pendingTasks,
      blockedBy: blockedRefs,
    });

    setSubmitting(true);
    const result = await create({
      environmentId: activeScope.environmentId,
      input: {
        projectId: activeScope.projectId,
        tracker: activeScope.tracker,
        ...(activeScope.host === undefined ? {} : { host: activeScope.host }),
        scope: activeScope.scope,
        title: cleanTitle,
        body,
        labels: [WORKFLOW_STAGE_LABELS[effectiveStage]],
        assignees: [],
      },
    });
    setSubmitting(false);

    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not create the issue")),
        description: readableFailure(
          squashAtomCommandFailure(result),
          m(msg("The tracker refused it.")),
        ),
      });
      return;
    }

    refreshIssueLists(activeScope.environmentId);
    onOpenChange(false);
    onCreated({
      environmentId: activeScope.environmentId,
      projectId: activeScope.projectId,
      tracker: activeScope.tracker,
      host: activeScope.host ?? "",
      scope: activeScope.scope,
      key: result.value.key,
      url: result.value.url,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>New idea or task</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Capture an idea, list what still needs discussion, or break it into tasks directly on
              your issue tracker.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="t3-issue-create-form"
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {scopes.length > 1 && activeScope ? (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Repository</T>
                </span>
                <Menu>
                  <MenuTrigger render={<Button variant="outline" size="sm" className="w-full" />}>
                    <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate">
                      {activeScopePresentation ? (
                        <activeScopePresentation.Icon aria-hidden className="size-3.5 shrink-0" />
                      ) : null}
                      <span className="truncate">{activeScope.scope}</span>
                      <span className="truncate text-xs text-muted-foreground">
                        ({activeScope.projectTitle})
                      </span>
                    </span>
                    <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 opacity-60" />
                  </MenuTrigger>
                  <MenuPopup align="start">
                    {scopes.map((candidate) => {
                      const key = scopeOptionKey(candidate);
                      const presentation = issueTrackerPresentation(candidate.tracker);
                      return (
                        <MenuItem key={key} onClick={() => setSelectedScopeKey(key)}>
                          <presentation.Icon aria-hidden className="size-3.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate">{candidate.scope}</span>
                          <span className="text-xs text-muted-foreground">
                            {candidate.projectTitle}
                          </span>
                        </MenuItem>
                      );
                    })}
                  </MenuPopup>
                </Menu>
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Stage</T>
              </span>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                {OPEN_ISSUE_WORKFLOW_STAGES.map((candidate) => {
                  const meta = issueStagePresentation(candidate, resolve);
                  const selected = stage === candidate;
                  return (
                    <button
                      key={candidate}
                      type="button"
                      onClick={() => setStage(candidate)}
                      className={cn(
                        "flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-left text-xs font-medium transition-colors",
                        selected
                          ? "border-primary/50 bg-accent text-foreground"
                          : "border-border/70 bg-background text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )}
                    >
                      <meta.Icon
                        aria-hidden
                        className={cn("size-3.5 shrink-0", meta.toneClassName)}
                      />
                      <span className="truncate">{meta.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="t3-issue-create-title"
                className="text-xs font-medium text-muted-foreground"
              >
                <T>Title</T>
              </label>
              <Input
                id="t3-issue-create-title"
                autoFocus
                placeholder={gt`What's the idea or goal?`}
                value={title}
                disabled={submitting}
                onChange={(event) => setTitle(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="t3-issue-create-description"
                className="text-xs font-medium text-muted-foreground"
              >
                <T>Notes</T>
              </label>
              <Textarea
                id="t3-issue-create-description"
                rows={3}
                placeholder={gt`Context, rough thoughts, or expected outcome…`}
                value={description}
                disabled={submitting}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Open questions to clarify</T>
              </span>
              {questions.length > 0 ? (
                <ul className="flex flex-col gap-1">
                  {questions.map((question) => (
                    <li
                      key={question.id}
                      className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning-surface px-2.5 py-1 text-xs"
                    >
                      <span className="min-w-0 flex-1 break-words">{question.text}</span>
                      <button
                        type="button"
                        aria-label={gt`Remove question`}
                        className="text-muted-foreground hover:text-foreground"
                        onClick={() =>
                          setQuestions((prev) => prev.filter((item) => item.id !== question.id))
                        }
                      >
                        <XIcon aria-hidden className="size-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="flex items-center gap-1.5">
                <Input
                  size="sm"
                  placeholder={gt`Add an unresolved question and press Enter`}
                  value={questionDraft}
                  disabled={submitting}
                  onChange={(event) => setQuestionDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    addQuestion();
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={submitting || questionDraft.trim().length === 0}
                  onClick={addQuestion}
                >
                  <PlusIcon aria-hidden className="size-3.5" />
                  <T>Add</T>
                </Button>
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Tasks</T>
              </span>
              {tasks.length > 0 ? (
                <ul className="flex flex-col gap-1">
                  {tasks.map((task) => (
                    <li
                      key={task.id}
                      className="flex items-center gap-2 rounded-md border border-border/70 bg-muted/30 px-2.5 py-1 text-xs"
                    >
                      <span className="min-w-0 flex-1 break-words">{task.text}</span>
                      <button
                        type="button"
                        aria-label={gt`Remove task`}
                        className="text-muted-foreground hover:text-foreground"
                        onClick={() =>
                          setTasks((prev) => prev.filter((item) => item.id !== task.id))
                        }
                      >
                        <XIcon aria-hidden className="size-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="flex items-center gap-1.5">
                <Input
                  size="sm"
                  placeholder={gt`Add a concrete task and press Enter`}
                  value={taskDraft}
                  disabled={submitting}
                  onChange={(event) => setTaskDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    addTask();
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={submitting || taskDraft.trim().length === 0}
                  onClick={addTask}
                >
                  <PlusIcon aria-hidden className="size-3.5" />
                  <T>Add</T>
                </Button>
              </div>
            </div>

            {openCandidates.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Blocked by</T>
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {blockedByIds.map((id) => {
                    const match = entries.find((entry) => entryIdentity(entry) === id);
                    if (!match) return null;
                    return (
                      <Badge key={id} variant="outline" size="default">
                        <LinkIcon aria-hidden className="size-3" />
                        <span>{match.displayKey}</span>
                        <span className="max-w-40 truncate">{match.title}</span>
                        <button
                          type="button"
                          aria-label={gt`Remove dependency`}
                          className="ml-0.5 text-muted-foreground hover:text-foreground"
                          onClick={() => toggleBlocker(id)}
                        >
                          <XIcon aria-hidden className="size-3" />
                        </button>
                      </Badge>
                    );
                  })}
                  <Menu>
                    <MenuTrigger render={<Button type="button" size="xs" variant="outline" />}>
                      <PlusIcon aria-hidden className="size-3" />
                      <T>Add blocker</T>
                    </MenuTrigger>
                    <MenuPopup align="start">
                      {openCandidates.slice(0, 25).map((candidate) => {
                        const id = entryIdentity(candidate);
                        const selected = blockedByIds.includes(id);
                        return (
                          <MenuItem key={id} onClick={() => toggleBlocker(id)}>
                            <span className="font-mono text-xs text-muted-foreground">
                              {candidate.displayKey}
                            </span>
                            <span className="min-w-0 flex-1 truncate">{candidate.title}</span>
                            {selected ? (
                              <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                            ) : null}
                          </MenuItem>
                        );
                      })}
                    </MenuPopup>
                  </Menu>
                </div>
              </div>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="t3-issue-create-form"
            disabled={submitting || !activeScope || title.trim().length === 0}
          >
            {submitting ? <T>Creating…</T> : <T>Create</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function entryIdentity(
  entry: Pick<EnvironmentIssueEntry, "environmentId" | "projectId" | "host" | "scope" | "key">,
) {
  return `${entry.environmentId}:${entry.projectId}:${entry.host.toLowerCase()}:${entry.scope.toLowerCase()}:${entry.key}`;
}
