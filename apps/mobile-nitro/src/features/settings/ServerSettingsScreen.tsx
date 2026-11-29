import { squashAtomCommandFailure, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type BranchNamingMode,
  type ResponseStreamingMode,
  type RuntimeMode,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadEnvMode,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import { type ReactNode, useState } from "react";
import { useNavigation, useRoute } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";

import type { ServerSettingsPage, SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ChoiceRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { EnvironmentPicker, type SettingsTarget, useSettingsTarget } from "./EnvironmentPicker.tsx";
import { SourceControlSections } from "./SourceControlScreens.tsx";

export const SERVER_SETTINGS_TITLES: Record<ServerSettingsPage, string> = {
  threads: "Threads",
  "source-control": "Source control & issues",
  worktrees: "Worktrees",
  maintenance: "Maintenance",
};

interface Choice<T> {
  readonly value: T;
  readonly title: string;
  readonly description: string;
}

const WORKSPACE_CHOICES: ReadonlyArray<Choice<ThreadEnvMode | null>> = [
  {
    value: null,
    title: "Inherit",
    description: "Use the repository's t3.json, or the current checkout.",
  },
  {
    value: "local",
    title: "Current checkout",
    description: "Start new threads in the existing workspace.",
  },
  {
    value: "worktree",
    title: "New worktree",
    description: "Give each new thread a separate checkout.",
  },
];

const RUNTIME_MODE_CHOICES: ReadonlyArray<Choice<RuntimeMode>> = [
  {
    value: "approval-required",
    title: "Supervised",
    description: "Ask before commands and file changes.",
  },
  {
    value: "auto-accept-edits",
    title: "Auto-accept edits",
    description: "Auto-approve edits, ask before other actions.",
  },
  {
    value: "auto",
    title: "Auto",
    description: "Supported providers approve routine actions; others still ask.",
  },
  {
    value: "full-access",
    title: "Full access",
    description: "Allow commands and edits without prompts.",
  },
];

const STREAMING_CHOICES: ReadonlyArray<Choice<ResponseStreamingMode>> = [
  {
    value: "turn",
    title: "After the turn",
    description: "Show the answer when the agent finishes.",
  },
  {
    value: "paragraph",
    title: "Finished paragraphs",
    description: "Show each paragraph or code block as it completes.",
  },
];

const SUBMODULE_CHOICES: ReadonlyArray<Choice<WorktreeSubmodules | null>> = [
  {
    value: null,
    title: "Inherit",
    description: "Use the repository's t3.json, or initialize recursively.",
  },
  { value: "recursive", title: "Recursive", description: "Initialize nested submodules too." },
  {
    value: "top-level",
    title: "Top level only",
    description: "Skip submodules declared inside other submodules.",
  },
  { value: "none", title: "Skip", description: "Leave submodules empty for a setup script." },
];

const BRANCH_NAMING_CHOICES: ReadonlyArray<Choice<BranchNamingMode>> = [
  {
    value: "static",
    title: "Static prefix",
    description: "Add your prefix to the generated branch name.",
  },
  {
    value: "semantic",
    title: "Semantic prefix",
    description: "Let the model choose feat/, fix/ or chore/, or another prefix.",
  },
  {
    value: "custom",
    title: "Custom instructions",
    description: "Generate the complete name with no added prefix or suffix.",
  },
];

const AUTO_SETTLE_DEFAULT_DAYS = 7;

type BooleanSettingKey = {
  [K in keyof ServerSettings]-?: ServerSettings[K] extends boolean ? K : never;
}[keyof ServerSettings];

export function ServerSettingsScreen() {
  const { page } = useRoute().params as SettingsRoutes["ServerSettings"];
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { targets, target } = useSettingsTarget();
  const canWrite = useEnvironmentScope(target?.environmentId ?? null, AuthSettingsWriteScope);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (target === null) {
    return (
      <SettingsPage>
        <Note>Connect an environment to change its settings.</Note>
      </SettingsPage>
    );
  }

  const settings = target.serverConfig.settings;
  const policy = target.serverConfig.managedPolicy;
  const locked = (key: keyof ServerSettings) => isManagedSettingPath(policy, key);
  const disabledFor = (key: keyof ServerSettings) => !canWrite || pending || locked(key);
  const managedNote = (...keys: ReadonlyArray<keyof ServerSettings>) =>
    policy !== undefined && keys.some(locked) ? `Managed by ${policy.organization}.` : undefined;

  const write = (patch: ServerSettingsPatch) => {
    if (pending || !canWrite) return;
    setPending(true);
    setError(null);
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId: target.environmentId,
      input: { patch },
    }).then((result) => {
      setPending(false);
      if (result._tag === "Failure") {
        const failure = squashAtomCommandFailure(result);
        setError(failure instanceof Error ? failure.message : "Could not save settings.");
      }
    });
  };

  const choices = <K extends keyof ServerSettings>(
    key: K,
    title: string,
    options: ReadonlyArray<Choice<ServerSettings[K]>>,
  ) => (
    <GroupedSection title={title} {...footerOf(managedNote(key))}>
      {options.map((option) => (
        <ChoiceRow
          key={String(option.value)}
          title={option.title}
          description={option.description}
          selected={settings[key] === option.value}
          disabled={disabledFor(key)}
          onPress={() => write({ [key]: option.value } as ServerSettingsPatch)}
        />
      ))}
    </GroupedSection>
  );
  const toggle = (key: BooleanSettingKey, title: string, description: string) => (
    <ToggleRow
      title={title}
      description={managedNote(key) ?? description}
      value={settings[key]}
      disabled={disabledFor(key)}
      onChange={(value) => write({ [key]: value } as ServerSettingsPatch)}
    />
  );

  return (
    <SettingsPage>
      <EnvironmentPicker targets={targets} selected={target} />
      {canWrite ? null : (
        <Note>{`This connection can view ${target.label}'s settings but can't change them.`}</Note>
      )}
      {page === "threads" ? (
        <>
          {choices("defaultThreadEnvMode", "Default workspace", WORKSPACE_CHOICES)}
          {choices("defaultRuntimeMode", "Default permissions", RUNTIME_MODE_CHOICES)}
          {choices("responseStreamingMode", "Response streaming", STREAMING_CHOICES)}
          <GroupedSection title="Preview browser">
            {toggle(
              "enableAgentBrowserAccess",
              "Agent browser access",
              "Allow agents to use the in-app preview browser.",
            )}
          </GroupedSection>
          <GroupedSection title="Usage limits">
            {toggle(
              "autoResumeLimitedThreads",
              "Resume after usage limits",
              "Automatically resume threads when their usage limits reset.",
            )}
            {toggle(
              "snoozeLimitedThreads",
              "Snooze until limits reset",
              "Snooze threads until their usage limits reset.",
            )}
          </GroupedSection>
          <GroupedSection title="Auto-settle">
            {toggle("sidebarAutoSettleOnMerge", "Auto-settle merged threads", "")}
            <ToggleRow
              title="Auto-settle inactive threads"
              description={
                settings.sidebarAutoSettleAfterDays === null
                  ? "Off"
                  : `After ${settings.sidebarAutoSettleAfterDays} days without activity.`
              }
              value={settings.sidebarAutoSettleAfterDays !== null}
              disabled={disabledFor("sidebarAutoSettleAfterDays")}
              onChange={(value) =>
                write({ sidebarAutoSettleAfterDays: value ? AUTO_SETTLE_DEFAULT_DAYS : null })
              }
            />
          </GroupedSection>
        </>
      ) : null}
      {page === "source-control" ? (
        <>
          <SourceControlSections target={target} canWrite={canWrite} />
          <GroupedSection title="Pull requests">
            {toggle(
              "removeAgentCreditsOnMerge",
              "Remove agent credits when merging",
              "Remove recognized agent credits from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.",
            )}
          </GroupedSection>
          <GroupedSection title="Default branch">
            {toggle(
              "defaultAutoPull",
              "Automatically pull",
              "Keep the default branch current when there are no local changes.",
            )}
          </GroupedSection>
          <GroupedSection title="Clones">
            {toggle(
              "ghqCloneLayout",
              "Clone into host folders",
              "Clones go to github.com/owner/repo under the Add project folder, like ghq.",
            )}
          </GroupedSection>
        </>
      ) : null}
      {page === "worktrees" ? (
        <>
          <GroupedSection title="New worktrees">
            {toggle(
              "newWorktreesStartFromOrigin",
              "Start from remote",
              "Use the latest commit of the base branch's remote branch, or your local branch when it is missing.",
            )}
          </GroupedSection>
          {choices("worktreeSubmodules", "Worktree submodules", SUBMODULE_CHOICES)}
          {choices("branchNamingMode", "Worktree branch naming", BRANCH_NAMING_CHOICES)}
          <Note>{`Prefix: ${settings.branchNamePrefix || "none"}. Edit the prefix and instructions in web or desktop Settings.`}</Note>
        </>
      ) : null}
      {page === "maintenance" ? (
        <MaintenanceSections
          target={target}
          toggle={toggle}
          onOpenEnvironment={(environmentId) => navigation.push("Environment", { environmentId })}
          targets={targets}
        />
      ) : null}
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </SettingsPage>
  );
}

const footerOf = (footer: string | undefined) => (footer === undefined ? {} : { footer });

function MaintenanceSections(props: {
  readonly target: SettingsTarget;
  readonly targets: ReadonlyArray<SettingsTarget>;
  readonly toggle: (
    key:
      | "enableProviderUpdateChecks"
      | "continueThreadsAfterServerUpdate"
      | "keepAwakeWhileAgentsWork",
    title: string,
    description: string,
  ) => ReactNode;
  readonly onOpenEnvironment: (environmentId: SettingsTarget["environmentId"]) => void;
}) {
  return (
    <>
      <GroupedSection title="Manage environments">
        {props.targets.map((target) => (
          <GroupedRow
            key={target.environmentId}
            icon="server.rack"
            title={target.label}
            detail="Server and provider updates"
            chevron
            onPress={() => props.onOpenEnvironment(target.environmentId)}
          />
        ))}
      </GroupedSection>
      <GroupedSection title="Updates">
        {props.toggle(
          "enableProviderUpdateChecks",
          "Check provider updates",
          "Check installed provider CLIs for newer versions and fetch model catalog updates.",
        )}
        {props.toggle(
          "continueThreadsAfterServerUpdate",
          "Continue after restart",
          "Resume interrupted threads after an update or restart.",
        )}
        {props.toggle(
          "keepAwakeWhileAgentsWork",
          "Keep awake while agents work",
          "Stop the computer from sleeping while agents work.",
        )}
      </GroupedSection>
    </>
  );
}
