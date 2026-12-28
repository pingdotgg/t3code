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
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { IssueListInput } from "@t3tools/contracts/issue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  forgeEnvironmentsAtom,
  formatQueryError,
  issues,
  mergedIssueLists,
} from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { ButtonChip, FilterMenuChip } from "../../ui/MenuChips.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, dismissKeyboard } from "../../ui/uikit.ts";
import { newIssueDraftAtom, newIssueEnvironmentIdsAtom } from "./cabricodeNewIssueState.ts";
import { refreshIssueLists } from "./issueAccess.ts";

// The Issues screen's own first listing, so opening the sheet there reads nothing new.
const LIST_INPUT: IssueListInput = { state: "open", involvement: "all", limit: 50 };

const PROBLEMS: Readonly<Record<Exclude<IssueDraftProblem, "title-missing">, string>> = {
  "title-too-long": msg("The title is too long."),
  "body-too-long": msg("The description is too long."),
  "too-many-labels": msg("Choose fewer labels."),
  "too-many-assignees": msg("This template assigns too many people."),
};

const BLANK = "";
const NOT_ASKED = Atom.make(AsyncResult.initial<never, never>()).pipe(Atom.keepAlive);

/** apps/mobile's NewIssueScreen: files an issue in one of the projects' trackers and opens it. */
export function NewIssueScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const environments = useAtomValue(forgeEnvironmentsAtom);
  const environmentIds = useAtomValue(newIssueEnvironmentIdsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const list = useAtomValue(
    mergedIssueLists.atom(
      environmentIds.map((environmentId) => ({ environmentId, input: LIST_INPUT })),
    ),
  );
  const scopes = newIssueScopes(list.answers, projects);
  const [draft, setDraft] = useAtom(newIssueDraftAtom);
  // The native fields keep their own text, so text the app writes mounts them again.
  const [revision, setRevision] = useState(0);
  const [pickedScopeId, setPickedScopeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const scope = scopes.find((candidate) => candidate.id === pickedScopeId) ?? scopes[0];
  const target = scope && { environmentId: scope.environmentId, input: scope.input };
  const templateResult = useAtomValue(
    target && scope.capabilities.templates ? issues.templates(target) : NOT_ASKED,
  );
  const candidateResult = useAtomValue(
    target && scope.capabilities.labels ? issues.candidates(target) : NOT_ASKED,
  );
  const templateList = AsyncResult.getOrElse(templateResult, () => null);
  const templates = templateList?.templates ?? [];
  const allowsBlank = templateList?.blankIssuesEnabled !== false || templates.length === 0;
  const candidates = AsyncResult.getOrElse(candidateResult, () => null);
  const offeredLabels = [
    ...new Set([...(candidates?.labels.map(({ name }) => name) ?? []), ...draft.labels]),
  ];
  const problem = issueDraftProblem(draft);
  const ready =
    scope !== undefined && problem === null && (draft.template !== null || allowsBlank) && !busy;

  const scopeLabel = ({ environmentId, input }: (typeof scopes)[number]) =>
    [
      input.scope,
      environmentIds.length > 1
        ? environments.find((each) => each.environmentId === environmentId)?.label
        : null,
    ]
      .filter(Boolean)
      .join(" · ");

  const rewrite = (next: typeof draft) => {
    setDraft(next);
    setRevision((current) => current + 1);
  };
  const pickScope = (next: string) => {
    if (busy || next === scope?.id) return;
    setPickedScopeId(next);
    // Templates, labels and people belong to the scope they came from. What was typed stays.
    rewrite({
      ...applyIssueTemplateToDraft(draft, null),
      body: issueTemplateDiscardsBody(draft) ? draft.body : "",
      labels: [],
      assignees: [],
    });
  };
  const pickTemplate = async (key: string) => {
    if (busy || key === (draft.template?.key ?? BLANK)) return;
    const template = templates.find((candidate) => candidate.key === key) ?? null;
    if (
      issueTemplateDiscardsBody(draft) &&
      !(await confirmAlert({
        title: mNow(msg("Replace the description you wrote?")),
        message: "",
        confirmTitle: mNow(msg({ context: "button that replaces the typed text" })`Replace`),
        destructive: true,
      }))
    ) {
      return;
    }
    rewrite(applyIssueTemplateToDraft(draft, template));
  };
  const discard = () => {
    setDraft(EMPTY_ISSUE_DRAFT);
    navigation.goBack();
  };

  const submit = async () => {
    if (!ready || inFlight.current) return;
    const { environmentId, input, capabilities } = scope;
    inFlight.current = true;
    dismissKeyboard();
    setBusy(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      issues.create,
      {
        environmentId,
        input: {
          ...input,
          title: draft.title.trim(),
          body: draft.body,
          labels: capabilities.labels ? draft.labels : [],
          assignees: capabilities.assignees ? draft.assignees : [],
        },
      },
      { reportFailure: false },
    );
    inFlight.current = false;
    setBusy(false);
    if (result._tag !== "Success") {
      setError(commandError(result));
      return;
    }
    refreshIssueLists(environmentId);
    setDraft(EMPTY_ISSUE_DRAFT);
    // Takes this sheet's place, so nothing has to close first.
    openAppLink({
      kind: "issue",
      environmentId,
      projectId: input.projectId,
      tracker: input.tracker,
      ...(input.host === undefined ? {} : { host: input.host }),
      scope: input.scope,
      issueKey: result.value.key,
    });
  };

  const notice =
    environmentIds.length === 0
      ? m(msg("Connect an environment where you may change issues."))
      : scopes.length > 0
        ? null
        : list.isPending
          ? m(msg("Loading your repositories…"))
          : list.failure === null
            ? m(msg("None of your projects has a tracker that takes new issues."))
            : formatQueryError(list.failure, m);
  const failure =
    error ??
    (templateResult._tag === "Failure" ? formatQueryError(templateResult.cause, m) : null) ??
    (problem === null || problem === "title-missing" ? null : m(PROBLEMS[problem]));
  const written = draft.title !== "" || draft.body !== "" || draft.labels.length > 0;
  const templateChoices = [
    ...(allowsBlank ? [{ key: BLANK, name: m(msg("Blank issue")) }] : []),
    ...templates,
  ];

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: m(msg("New issue")),
          subtitle: scope
            ? scopeLabel(scope)
            : m(msg("File an issue in one of your projects' trackers.")),
        }}
      />
      <ScrollPage lazy gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {notice === null ? null : (
          <Text key="notice" fontSize={14} color={theme.secondary} numberOfLines={0}>
            {notice}
          </Text>
        )}
        {scope && (scopes.length > 1 || templates.length > 0) ? (
          <View key="choices" layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {scopes.length > 1 ? (
              <FilterMenuChip
                key="scope"
                label={scopeLabel(scope)}
                accessibilityTitle={m(msg("Where"))}
                items={scopes.map((option) => ({
                  id: option.id,
                  title: scopeLabel(option),
                  systemImage: undefined,
                  group: "scope",
                  on: option.id === scope.id,
                }))}
                onSelect={pickScope}
              />
            ) : null}
            {templates.length > 0 ? (
              <FilterMenuChip
                key="template"
                label={
                  draft.template?.name ??
                  (allowsBlank ? m(msg("Blank issue")) : m(msg("Choose a template")))
                }
                accessibilityTitle={m(msg("Template"))}
                items={templateChoices.map(({ key, name }) => ({
                  id: key,
                  title: name,
                  systemImage: undefined,
                  group: "template",
                  on: key === (draft.template?.key ?? BLANK),
                }))}
                onSelect={(key) => void pickTemplate(key)}
              />
            ) : null}
          </View>
        ) : null}
        {draft.template?.about ? (
          <Text key="about" fontSize={13} color={theme.secondary} numberOfLines={0}>
            {draft.template.about}
          </Text>
        ) : null}
        <View
          key={`title:${revision}`}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
        >
          <TextInput
            defaultValue={draft.title}
            placeholder={m(msg({ context: "issue title field" })`Title`)}
            onTextChanged={({ text }) => setDraft((current) => ({ ...current, title: text }))}
            layout={{ height: 48 }}
          />
        </View>
        <View
          key={`body:${revision}`}
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 8 }}
          style={{ background: theme.groupedCard, cornerRadius: 20 }}
        >
          <TextInput
            defaultValue={draft.body}
            multiline
            placeholder={m(msg("Write in Markdown…"))}
            onTextChanged={({ text }) => setDraft((current) => ({ ...current, body: text }))}
            layout={{ minHeight: 192 }}
          />
        </View>
        {offeredLabels.length > 0 && scope?.capabilities.labels ? (
          <View key="labels" layout={{ gap: 8 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
              {m(msg("Labels"))}
            </Text>
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {offeredLabels.map((label) => (
                <ButtonChip
                  key={label}
                  chip={{
                    id: label,
                    label,
                    active: draft.labels.includes(label),
                    onPress: () => setDraft((current) => toggleIssueDraftLabel(current, label)),
                  }}
                />
              ))}
            </View>
          </View>
        ) : null}
        {draft.assignees.length > 0 && scope?.capabilities.assignees ? (
          <View key="assignees" layout={{ gap: 4 }}>
            <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
              {m(msg("Assigned by this template"))}
            </Text>
            <Text fontSize={14} color={theme.foreground} numberOfLines={0}>
              {draft.assignees.join(", ")}
            </Text>
          </View>
        ) : null}
        {failure === null ? null : (
          <Text key="error" fontSize={14} color={theme.danger} numberOfLines={0}>
            {failure}
          </Text>
        )}
        <Button
          key="create"
          fullWidth
          tone="contrast"
          label={busy ? m(msg("Creating issue…")) : m(msg("Create issue"))}
          disabled={!ready}
          onPress={() => void submit()}
        />
        {written ? (
          <Button
            key="discard"
            fullWidth
            tone="text"
            label={m(msg("Discard"))}
            disabled={busy}
            onPress={discard}
          />
        ) : null}
      </ScrollPage>
    </View>
  );
}
