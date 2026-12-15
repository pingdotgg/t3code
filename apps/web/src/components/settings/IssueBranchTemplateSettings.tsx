import {
  isGitHostTracker,
  issueLaunchSupport,
  issueTrackerName,
} from "@t3tools/client-runtime/issue-launch";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  DEFAULT_ISSUE_BRANCH_TEMPLATE,
  ISSUE_BRANCH_TEMPLATE_VARIABLES,
  resolveIssueBranchName,
  unknownIssueBranchVariables,
  type IssueBranchValues,
} from "@t3tools/shared/issueBranchName";
import { T, useGT, Var } from "gt-react";
import { useRef, useState } from "react";

import { useProjects } from "../../state/entities";
import { issueTrackerEnvironment } from "../../state/issueTrackers";
import { useEnvironmentQuery } from "../../state/query";
import { issueTrackerPresentation } from "../issue/issuePresentation";
import { Input } from "../ui/input";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** Linear names a branch itself; a template replaces that name, an empty one keeps it. */
const LINEAR_OWN_BRANCH = "ada/eng-123-fix-login-redirect";

function sampleIssue(tracker: string): IssueBranchValues {
  const title = "Fix login redirect";
  if (tracker === "linear") return { key: "ENG-123", title, user: "ada", scope: "ENG", type: "" };
  if (isGitHostTracker(tracker)) {
    return { key: "123", title, user: "ada", scope: "acme/web", type: "" };
  }
  return { key: "PROJ-12", title, user: "ada", scope: "PROJ", type: "Bug" };
}

/**
 * The trackers the workspace launches from: standalone trackers with an account, and the git
 * hosts its projects' repositories live on.
 */
function useLaunchTrackers(environmentId: EnvironmentId | null): ReadonlyArray<string> {
  const { targets } = useSettingsScope();
  const environmentIds = new Set<string>(targets.map((target) => target.environmentId));
  const connections = useEnvironmentQuery(
    environmentId === null
      ? null
      : issueTrackerEnvironment.connections({ environmentId, input: {} }),
  ).data;
  const standalone = [...(connections?.trackers ?? []), ...(connections?.accounts ?? [])]
    .filter((tracker) => tracker.connected)
    .map((tracker) => tracker.tracker);
  const gitHosts = useProjects()
    .filter((project) => environmentIds.has(project.environmentId))
    .flatMap((project) => {
      const provider = project.repositoryIdentity?.provider;
      return provider !== undefined && isGitHostTracker(provider) ? [provider] : [];
    });
  return [...new Set([...standalone, ...gitHosts])];
}

function BranchTemplateRow({
  tracker,
  saved,
  mixed,
  onSave,
}: {
  readonly tracker: string;
  readonly saved: string;
  readonly mixed: boolean;
  readonly onSave: (template: string) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(mixed ? "" : saved);
  const edited = useRef(false);
  const name = issueTrackerName(tracker);
  const { Icon } = issueTrackerPresentation(tracker);
  const unknown = unknownIssueBranchVariables(draft);
  const example = resolveIssueBranchName({
    template: draft,
    trackerBranchName: tracker === "linear" ? LINEAR_OWN_BRANCH : null,
    values: sampleIssue(tracker),
  });
  const save = () => {
    if (!edited.current) return;
    edited.current = false;
    const value = draft.trim();
    if (mixed || value !== saved) onSave(value);
  };
  return (
    <SettingsRow
      serverScoped
      settingKeys={["issueBranchTemplates"]}
      settingField={tracker}
      mixed={mixed}
      title={
        <span className="inline-flex items-center gap-1.5">
          <Icon className="size-3.5" />
          {name}
        </span>
      }
      description={
        unknown.length > 0 ? (
          <span className="text-destructive-foreground">
            {gt`Unknown variables are left empty: ${{ variables: unknown.map((variable) => `{${variable}}`).join(" ") }}`}
          </span>
        ) : example.length > 0 ? (
          <T>
            For example <Var>{<code className="font-mono">{example}</code>}</Var>
          </T>
        ) : null
      }
      control={
        <Input
          className="w-72"
          aria-label={gt`Branch name template for ${{ tracker: name }}`}
          autoCapitalize="none"
          spellCheck={false}
          value={draft}
          placeholder={
            mixed
              ? gt({ context: "values differ across targets" })`Mixed`
              : tracker === "linear"
                ? gt`Empty: ${{ tracker: name }}'s own branch name`
                : gt`Empty: ${{ template: DEFAULT_ISSUE_BRANCH_TEMPLATE }}`
          }
          onChange={(event) => {
            edited.current = true;
            setDraft(event.target.value);
          }}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter") save();
          }}
        />
      }
    />
  );
}

/** The branch a launch from an issue works on, per tracker kind. */
export function IssueBranchTemplateSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { targets, connectedEnvironments } = useSettingsScope();
  const scopeKey = targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");
  const trackers = useLaunchTrackers(environmentId);
  // An older server drops the setting, so it would snap back after every save.
  const supported =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every(
      (environment) => issueLaunchSupport(environment.serverConfig).issueLaunch,
    );
  if (!supported || trackers.length === 0) return null;
  const templates = settings.issueBranchTemplates;
  const templateOf = (record: Readonly<Record<string, string>>, tracker: string) =>
    record[tracker] ?? "";
  const mixedFor = (tracker: string) =>
    targets.some(
      (target) =>
        templateOf(target.settings.issueBranchTemplates, tracker) !==
        templateOf(templates, tracker),
    );
  // Records merge per key on the server, so clearing writes "" rather than dropping the key.
  const save = (tracker: string, template: string) =>
    updateSettings({ issueBranchTemplates: { [tracker]: template } });
  const variables = ISSUE_BRANCH_TEMPLATE_VARIABLES.map((variable) => `{${variable}}`).join(" ");
  return (
    <SettingsSection
      id={searchableSetting("issue-branch-templates").id}
      title={gt`Branch names from issues`}
      description={
        <T>
          The branch Start chat and Run pipeline create from an issue. Variables:{" "}
          <Var>{<code className="font-mono">{variables}</code>}</Var>
        </T>
      }
    >
      {trackers.map((tracker) => {
        const mixed = mixedFor(tracker);
        const saved = templateOf(templates, tracker);
        return (
          <BranchTemplateRow
            key={`${scopeKey}:${mixed}:${tracker}:${saved}`}
            tracker={tracker}
            saved={saved}
            mixed={mixed}
            onSave={(template) => save(tracker, template)}
          />
        );
      })}
    </SettingsSection>
  );
}
