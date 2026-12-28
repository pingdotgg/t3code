import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  applyIssueTemplateToDraft,
  EMPTY_ISSUE_DRAFT,
  issueDraftProblem,
  type IssueDraftProblem,
  issueTemplateDiscardsBody,
  newIssueScopes,
  toggleIssueDraftLabel,
} from "@t3tools/client-runtime/cabricode-issue-composer";
import type { IssueListInput } from "@t3tools/contracts/issue";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { useProjects } from "../../state/entities";
import { issueEnvironment, refreshIssueLists, useIssueList } from "../../state/issues";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkspaceState } from "../../state/workspace";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { PullRequestSheetContent } from "../pull-requests/PullRequestSheetContent";
import { newIssueDraftAtom, newIssueEnvironmentIdsAtom } from "./cabricodeNewIssueState";
import { issueCommandError } from "./issuePresentation";

// The Issues screen's own first listing, so opening the sheet there reads nothing new.
const LIST_INPUT: IssueListInput = { state: "open", involvement: "all", limit: 50 };

const PROBLEMS: Readonly<Record<Exclude<IssueDraftProblem, "title-missing">, string>> = {
  "title-too-long": msg("The title is too long."),
  "body-too-long": msg("The description is too long."),
  "too-many-labels": msg("Choose fewer labels."),
  "too-many-assignees": msg("This template assigns too many people."),
};

const BLANK = "";

export function NewIssueScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const { environments } = useWorkspaceState();
  const environmentIds = useAtomValue(newIssueEnvironmentIdsAtom);
  const list = useIssueList(
    environmentIds.map((environmentId) => ({ environmentId, input: LIST_INPUT })),
  );
  const scopes = newIssueScopes(list.answers, useProjects());
  const [draft, setDraft] = useAtom(newIssueDraftAtom);
  const [pickedScopeId, setPickedScopeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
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
  const ready = scope !== undefined && problem === null && (draft.template !== null || allowsBlank);

  const scopeLabel = ({ environmentId, input }: (typeof scopes)[number]) =>
    [
      input.scope,
      environmentIds.length > 1
        ? environments.find((each) => each.environmentId === environmentId)?.environmentLabel
        : null,
    ]
      .filter(Boolean)
      .join(" · ");

  const pickScope = (next: string) => {
    if (next === scope?.id) return;
    setPickedScopeId(next);
    // Templates, labels and people belong to the scope they came from. What was typed stays.
    setDraft({
      ...applyIssueTemplateToDraft(draft, null),
      body: issueTemplateDiscardsBody(draft) ? draft.body : "",
      labels: [],
      assignees: [],
    });
  };
  const pickTemplate = (key: string) => {
    if (key === (draft.template?.key ?? BLANK)) return;
    const template = templates.find((candidate) => candidate.key === key) ?? null;
    const apply = () => setDraft(applyIssueTemplateToDraft(draft, template));
    if (!issueTemplateDiscardsBody(draft)) {
      apply();
      return;
    }
    void Dialog.confirm({
      title: gt`Replace the description you wrote?`,
      cancelText: gt({ context: "keep the typed description" })`Keep mine`,
      confirmText: gt({ context: "button that replaces the typed text" })`Replace`,
      destructive: true,
      onConfirm: apply,
    });
  };
  const discard = () => {
    setDraft(EMPTY_ISSUE_DRAFT);
    navigation.goBack();
  };

  const submit = async () => {
    if (!ready || inFlight.current) return;
    const { environmentId, input, capabilities } = scope;
    inFlight.current = true;
    setBusy(true);
    setError(null);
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
    inFlight.current = false;
    setBusy(false);
    if (result._tag !== "Success") {
      setError(issueCommandError(result, m));
      return;
    }
    refreshIssueLists(environmentId);
    setDraft(EMPTY_ISSUE_DRAFT);
    selectDetail({
      name: "Issue",
      params: {
        environmentId,
        projectId: input.projectId,
        tracker: input.tracker,
        ...(input.host === undefined ? {} : { host: input.host }),
        scope: input.scope,
        issueKey: result.value.key,
        url: result.value.url,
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
  const failure =
    error ??
    templateQuery.error ??
    (problem === null || problem === "title-missing" ? null : m(PROBLEMS[problem]));
  const written = draft.title !== "" || draft.body !== "" || draft.labels.length > 0;

  return (
    <PullRequestSheetContent
      busy={busy}
      title={gt`New issue`}
      subtitle={scope ? scopeLabel(scope) : gt`File an issue in one of your projects' trackers.`}
      footer={
        <View className="gap-2">
          <Button
            fullWidth
            tone="contrast"
            label={busy ? gt`Creating issue…` : gt`Create issue`}
            loading={busy}
            disabled={!ready}
            onPress={() => void submit()}
          />
          {written ? (
            <Button fullWidth tone="text" label={gt`Discard`} disabled={busy} onPress={discard} />
          ) : null}
        </View>
      }
    >
      {notice === null ? null : (
        <Text className="text-sm text-foreground-muted" accessibilityLiveRegion="polite">
          {notice}
        </Text>
      )}
      {scope && (scopes.length > 1 || templates.length > 0) ? (
        <View className="flex-row flex-wrap gap-2">
          {scopes.length > 1 ? (
            <ListFilterMenu
              label={scopeLabel(scope)}
              accessibilityLabel={gt`Where`}
              actions={scopes.map((option) => ({
                id: option.id,
                title: scopeLabel(option),
                state: option.id === scope.id ? "on" : "off",
              }))}
              onSelect={pickScope}
            />
          ) : null}
          {templates.length > 0 ? (
            <ListFilterMenu
              label={
                draft.template?.name ?? (allowsBlank ? gt`Blank issue` : gt`Choose a template`)
              }
              accessibilityLabel={gt`Template`}
              actions={[
                ...(allowsBlank ? [{ key: BLANK, name: gt`Blank issue` }] : []),
                ...templates,
              ].map(({ key, name }) => ({
                id: key,
                title: name,
                state: key === (draft.template?.key ?? BLANK) ? "on" : "off",
              }))}
              onSelect={pickTemplate}
            />
          ) : null}
        </View>
      ) : null}
      {draft.template?.about ? (
        <Text className="text-xs text-foreground-muted">{draft.template.about}</Text>
      ) : null}
      <TextInput
        editable={!busy}
        accessibilityLabel={gt`Issue title`}
        placeholder={gt({ context: "issue title field" })`Title`}
        placeholderTextColorClassName="accent-foreground-muted"
        value={draft.title}
        onChangeText={(title) => setDraft((current) => ({ ...current, title }))}
        className="min-h-12 rounded-[20px] bg-grouped-card px-4 text-base text-foreground"
      />
      <TextInput
        multiline
        editable={!busy}
        accessibilityLabel={gt`Issue description`}
        placeholder={gt`Write in Markdown…`}
        placeholderTextColorClassName="accent-foreground-muted"
        value={draft.body}
        onChangeText={(body) => setDraft((current) => ({ ...current, body }))}
        className="min-h-48 rounded-[20px] bg-grouped-card p-4 text-base text-foreground"
        style={{ textAlignVertical: "top" }}
      />
      {offeredLabels.length > 0 && scope?.capabilities.labels ? (
        <View className="gap-2">
          <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Labels`}</Text>
          <View className="flex-row flex-wrap gap-2">
            {offeredLabels.map((label) => (
              <Chip
                key={label}
                label={label}
                selected={draft.labels.includes(label)}
                disabled={busy}
                onPress={() => setDraft((current) => toggleIssueDraftLabel(current, label))}
              />
            ))}
          </View>
        </View>
      ) : null}
      {draft.assignees.length > 0 && scope?.capabilities.assignees ? (
        <View accessible className="gap-1">
          <Text className="text-sm font-t3-medium text-foreground-muted">
            {gt`Assigned by this template`}
          </Text>
          <Text className="text-sm text-foreground">{draft.assignees.join(", ")}</Text>
        </View>
      ) : null}
      {failure === null ? null : (
        <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
          {failure}
        </Text>
      )}
    </PullRequestSheetContent>
  );
}
