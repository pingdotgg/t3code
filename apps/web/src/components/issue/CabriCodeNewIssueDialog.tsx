import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  applyIssueTemplateToDraft,
  EMPTY_ISSUE_DRAFT,
  issueDraftProblem,
  type IssueDraftProblem,
  issueTemplateDiscardsBody,
  newIssueScopes,
  toggleIssueDraftLabel,
} from "@t3tools/client-runtime/cabricode-issue-composer";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type IssueListInput, type IssueTemplate } from "@t3tools/contracts/issue";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";

import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { issueEnvironment, refreshIssueLists, useIssueList } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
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
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { Toggle } from "../ui/toggle";
import {
  newIssueDialogAtom,
  newIssueDraftAtom,
  newIssueEnvironmentIdsAtom,
} from "./cabricodeNewIssueState";
import { readIssueListPreferences } from "./issueListPreferences";
import { issueTrackerPresentation } from "./issuePresentation";

export function CabriCodeNewIssueDialogHost() {
  const [open, setOpen] = useAtom(newIssueDialogAtom);
  if (!open) return null;
  const close = () => setOpen(false);
  return (
    <DialogWindow onWindowClosed={close}>
      <NewIssueDialog onClose={close} />
    </DialogWindow>
  );
}

// The issues page's own first listing, so opening the dialog there reads nothing new.
const LIST_INPUT: IssueListInput = { state: "open", involvement: "all", limit: 50 };

const PROBLEMS: Readonly<Record<Exclude<IssueDraftProblem, "title-missing">, string>> = {
  "title-too-long": msg("The title is too long."),
  "body-too-long": msg("The description is too long."),
  "too-many-labels": msg("Choose fewer labels."),
  "too-many-assignees": msg("This template assigns too many people."),
};

const BLANK = "";

function NewIssueDialog({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const environmentIds = useAtomValue(newIssueEnvironmentIdsAtom);
  const list = useIssueList(
    environmentIds.map((environmentId) => ({ environmentId, input: LIST_INPUT })),
  );
  const scopes = newIssueScopes(list.answers, useProjects());
  const [draft, setDraft] = useAtom(newIssueDraftAtom);
  const [pickedScopeId, setPickedScopeId] = useState<string | null>(null);
  // A template that waits for the answer to "replace what you wrote?".
  const [waiting, setWaiting] = useState<{ readonly template: IssueTemplate | null } | null>(null);
  const [state, setState] = useState<{ readonly busy: boolean; readonly error: string | null }>({
    busy: false,
    error: null,
  });
  const create = useAtomCommand(issueEnvironment.create, { reportFailure: false });

  const scope = scopes.find((candidate) => candidate.id === pickedScopeId) ?? scopes[0];
  const target = scope && { environmentId: scope.environmentId, input: scope.input };
  const templateQuery = useEnvironmentQuery(
    target && scope.capabilities.templates ? issueEnvironment.templates(target) : null,
  );
  const candidates = useEnvironmentQuery(
    target && scope.capabilities.labels ? issueEnvironment.candidates(target) : null,
  );
  const templates = templateQuery.data?.templates ?? [];
  const allowsBlank = templateQuery.data?.blankIssuesEnabled !== false || templates.length === 0;
  const offeredLabels = [
    ...new Set([...(candidates.data?.labels.map(({ name }) => name) ?? []), ...draft.labels]),
  ];
  const problem = issueDraftProblem(draft);
  const { busy } = state;

  const scopeLabel = ({ environmentId, input }: (typeof scopes)[number]) =>
    [
      input.scope,
      issueTrackerPresentation(input.tracker).providerName,
      environmentIds.length > 1
        ? environments.find((each) => each.environmentId === environmentId)?.label
        : null,
    ]
      .filter(Boolean)
      .join(" · ");

  const pickScope = (next: string | null) => {
    if (next === null || next === scope?.id) return;
    setPickedScopeId(next);
    setWaiting(null);
    // Templates, labels and people belong to the scope they came from. What was typed stays.
    setDraft({
      ...applyIssueTemplateToDraft(draft, null),
      body: issueTemplateDiscardsBody(draft) ? draft.body : "",
      labels: [],
      assignees: [],
    });
  };
  const applyTemplate = (template: IssueTemplate | null) => {
    setDraft(applyIssueTemplateToDraft(draft, template));
    setWaiting(null);
  };
  const pickTemplate = (key: string | null) => {
    if (key === null || key === (draft.template?.key ?? BLANK)) return;
    const template = templates.find((candidate) => candidate.key === key) ?? null;
    if (issueTemplateDiscardsBody(draft)) setWaiting({ template });
    else applyTemplate(template);
  };

  const submit = async () => {
    if (scope === undefined || problem !== null || busy) return;
    const { environmentId, input, capabilities } = scope;
    setState({ busy: true, error: null });
    const result = await create({
      environmentId,
      input: {
        ...input,
        title: draft.title.trim(),
        body: draft.body,
        labels: capabilities.labels ? draft.labels : [],
        assignees: capabilities.assignees ? draft.assignees : [],
      },
    });
    if (result._tag !== "Success") {
      setState({
        busy: false,
        error: isAtomCommandInterrupted(result)
          ? null
          : readableFailure(squashAtomCommandFailure(result), gt`Could not create the issue.`),
      });
      return;
    }
    refreshIssueLists(environmentId);
    setDraft(EMPTY_ISSUE_DRAFT);
    onClose();
    await navigate({
      to: "/issues",
      search: {
        ...readIssueListPreferences(),
        selectedEnvironmentId: environmentId,
        selectedProjectId: input.projectId,
        selectedHost: input.host,
        tracker: input.tracker,
        scope: input.scope,
        key: result.value.key,
      },
    });
  };

  const notice =
    environmentIds.length === 0
      ? gt`Connect an environment where you may change issues.`
      : scopes.length > 0
        ? null
        : list.isPending
          ? gt`Loading your repositories…`
          : (list.error ?? gt`None of your projects has a tracker that takes new issues.`);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <T>New issue</T>
          </DialogTitle>
          <DialogDescription>
            {scope ? scopeLabel(scope) : <T>File an issue in one of your projects' trackers.</T>}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={`${id}-form`}
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <fieldset className="space-y-4" disabled={busy || scope === undefined}>
              {notice === null ? null : (
                <p role="status" className="text-sm text-muted-foreground">
                  {notice}
                </p>
              )}
              {scope && scopes.length > 1 ? (
                <div className="space-y-1.5">
                  <Label id={`${id}-scope`}>
                    <T>Where</T>
                  </Label>
                  <Select value={scope.id} onValueChange={pickScope} disabled={busy}>
                    <SelectTrigger aria-labelledby={`${id}-scope`}>
                      <SelectValue>{scopeLabel(scope)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {scopes.map((option) => (
                        <SelectItem key={option.id} value={option.id}>
                          {scopeLabel(option)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
              {templates.length > 0 ? (
                <div className="space-y-1.5">
                  <Label id={`${id}-template`}>
                    <T>Template</T>
                  </Label>
                  <Select
                    value={draft.template?.key ?? (allowsBlank ? BLANK : null)}
                    onValueChange={pickTemplate}
                    disabled={busy}
                  >
                    <SelectTrigger aria-labelledby={`${id}-template`}>
                      <SelectValue>
                        {draft.template?.name ??
                          (allowsBlank ? gt`Blank issue` : gt`Choose a template`)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {allowsBlank ? (
                        <SelectItem value={BLANK}>
                          <T>Blank issue</T>
                        </SelectItem>
                      ) : null}
                      {templates.map(({ key, name }) => (
                        <SelectItem key={key} value={key}>
                          {name}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {draft.template?.about ? (
                    <p className="text-xs text-muted-foreground">{draft.template.about}</p>
                  ) : null}
                </div>
              ) : null}
              {templateQuery.error === null ? null : (
                <p role="alert" className="text-xs text-destructive">
                  {templateQuery.error}
                </p>
              )}
              {waiting === null ? null : (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-input bg-muted/32 px-3 py-2"
                >
                  <p className="text-sm">
                    <T>Replace the description you wrote?</T>
                  </p>
                  <div className="flex gap-2">
                    <Button size="sm" variant="ghost" onClick={() => setWaiting(null)}>
                      <T>Keep mine</T>
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => applyTemplate(waiting.template)}
                    >
                      <T context="button that replaces the typed text">Replace</T>
                    </Button>
                  </div>
                </div>
              )}
              <div className="space-y-1.5">
                <Label htmlFor={`${id}-title`}>
                  <T context="issue title field">Title</T>
                </Label>
                <Input
                  id={`${id}-title`}
                  nativeInput
                  autoFocus
                  required
                  value={draft.title}
                  onChange={(event) => setDraft({ ...draft, title: event.currentTarget.value })}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${id}-body`}>
                  <T>Description</T>
                </Label>
                <Textarea
                  id={`${id}-body`}
                  rows={8}
                  placeholder={gt`Write in Markdown…`}
                  value={draft.body}
                  onChange={(event) => setDraft({ ...draft, body: event.currentTarget.value })}
                />
              </div>
              {offeredLabels.length > 0 && scope?.capabilities.labels ? (
                <div className="space-y-1.5" role="group" aria-labelledby={`${id}-labels`}>
                  <Label id={`${id}-labels`}>
                    <T>Labels</T>
                  </Label>
                  <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                    {offeredLabels.map((label) => (
                      <Toggle
                        key={label}
                        size="xs"
                        variant="outline"
                        pressed={draft.labels.includes(label)}
                        onPressedChange={() => setDraft(toggleIssueDraftLabel(draft, label))}
                      >
                        {label}
                      </Toggle>
                    ))}
                  </div>
                </div>
              ) : null}
              {draft.assignees.length > 0 && scope?.capabilities.assignees ? (
                <div className="space-y-1.5" role="group" aria-labelledby={`${id}-assignees`}>
                  <Label id={`${id}-assignees`}>
                    <T>Assigned by this template</T>
                  </Label>
                  <div className="flex flex-wrap gap-1.5">
                    {draft.assignees.map((login) => (
                      <Badge key={login} variant="outline">
                        {login}
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}
              {problem !== null && problem !== "title-missing" ? (
                <p role="alert" className="text-xs text-destructive">
                  {m(PROBLEMS[problem])}
                </p>
              ) : null}
              {state.error === null ? null : (
                <p role="alert" className="text-xs text-destructive">
                  {state.error}
                </p>
              )}
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              setDraft(EMPTY_ISSUE_DRAFT);
              onClose();
            }}
          >
            <T>Discard</T>
          </Button>
          <Button
            type="submit"
            form={`${id}-form`}
            size="sm"
            disabled={
              busy ||
              scope === undefined ||
              problem !== null ||
              (draft.template === null && !allowsBlank)
            }
          >
            {busy ? gt`Creating issue…` : gt`Create issue`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
