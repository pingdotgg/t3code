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
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { useNavigation, useRoute } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { ServerSettingsPage, SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ChoiceRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { EnvironmentPicker, type SettingsTarget, useSettingsTarget } from "./EnvironmentPicker.tsx";
import { SourceControlSections } from "./SourceControlScreens.tsx";

export const SERVER_SETTINGS_TITLES: Record<ServerSettingsPage, string> = {
  threads: msg("Threads", { $context: "settings page title" }),
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
};

interface Choice<T> {
  readonly value: T;
  readonly title: string;
  readonly description: string;
}

const WORKSPACE_CHOICES: ReadonlyArray<Choice<ThreadEnvMode | null>> = [
  {
    value: null,
    title: msg("Inherit", { $context: "use the inherited value" }),
    description: msg("Use the repository's t3.json, or the current checkout."),
  },
  {
    value: "local",
    title: msg("Current checkout"),
    description: msg("Start new threads in the existing workspace."),
  },
  {
    value: "worktree",
    title: msg("New worktree"),
    description: msg("Give each new thread a separate checkout."),
  },
];

const RUNTIME_MODE_CHOICES: ReadonlyArray<Choice<RuntimeMode>> = [
  {
    value: "approval-required",
    title: msg("Supervised"),
    description: msg("Ask before commands and file changes."),
  },
  {
    value: "auto-accept-edits",
    title: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
  },
  {
    value: "auto",
    title: msg("Auto"),
    description: msg("Supported providers approve routine actions; others still ask."),
  },
  {
    value: "full-access",
    title: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
  },
];

const STREAMING_CHOICES: ReadonlyArray<Choice<ResponseStreamingMode>> = [
  {
    value: "turn",
    title: msg("After the turn"),
    description: msg("Show the answer when the agent finishes."),
  },
  {
    value: "paragraph",
    title: msg("Finished paragraphs"),
    description: msg("Show each paragraph or code block as it completes."),
  },
];

const SUBMODULE_CHOICES: ReadonlyArray<Choice<WorktreeSubmodules | null>> = [
  {
    value: null,
    title: msg("Inherit", { $context: "use the inherited value" }),
    description: msg("Use the repository's t3.json, or initialize recursively."),
  },
  {
    value: "recursive",
    title: msg("Recursive", { $context: "initialize submodules recursively" }),
    description: msg("Initialize nested submodules too."),
  },
  {
    value: "top-level",
    title: msg("Top level only"),
    description: msg("Skip submodules declared inside other submodules."),
  },
  {
    value: "none",
    title: msg("Skip", { $context: "do not initialize submodules" }),
    description: msg("Leave submodules empty for a setup script."),
  },
];

const BRANCH_NAMING_CHOICES: ReadonlyArray<Choice<BranchNamingMode>> = [
  {
    value: "static",
    title: msg("Static prefix"),
    description: msg("Add your prefix to the generated branch name."),
  },
  {
    value: "semantic",
    title: msg("Semantic prefix"),
    description: msg("Let the model choose {examples}, or another prefix.", {
      examples: "feat/, fix/, refactor/",
    }),
  },
  {
    value: "custom",
    title: msg("Custom instructions"),
    description: msg("Generate the complete name with no added prefix or suffix."),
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
  const m = useMessages();

  if (target === null) {
    return (
      <SettingsPage>
        <Note>{m(msg("Connect an environment to change its settings."))}</Note>
      </SettingsPage>
    );
  }

  const settings = target.serverConfig.settings;
  const policy = target.serverConfig.managedPolicy;
  const locked = (key: keyof ServerSettings) => isManagedSettingPath(policy, key);
  const disabledFor = (key: keyof ServerSettings) => !canWrite || pending || locked(key);
  const managedNote = (...keys: ReadonlyArray<keyof ServerSettings>) =>
    policy !== undefined && keys.some(locked)
      ? m(msg("Managed by {organization}.", { organization: policy.organization }))
      : undefined;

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
        setError(failure instanceof Error ? failure.message : mNow(msg("Could not save settings")));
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
          title={m(option.title)}
          description={m(option.description)}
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
        <Note>
          {m(
            msg("This connection can view {environment}''s settings but can't change them.", {
              environment: target.label,
            }),
          )}
        </Note>
      )}
      {page === "threads" ? (
        <>
          {choices("defaultThreadEnvMode", m(msg("Default workspace")), WORKSPACE_CHOICES)}
          {choices("defaultRuntimeMode", m(msg("Default permissions")), RUNTIME_MODE_CHOICES)}
          {choices("responseStreamingMode", m(msg("Response streaming")), STREAMING_CHOICES)}
          <GroupedSection title={m(msg("Preview browser"))}>
            {toggle(
              "enableAgentBrowserAccess",
              m(msg("Agent browser access")),
              m(msg("Allow agents to use the in-app preview browser.")),
            )}
          </GroupedSection>
          <GroupedSection title={m(msg("Usage limits"))}>
            {toggle(
              "autoResumeLimitedThreads",
              m(msg("Resume after usage limits")),
              m(
                msg(
                  "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.",
                ),
              ),
            )}
            {toggle(
              "snoozeLimitedThreads",
              m(msg("Snooze until limits reset")),
              m(
                msg(
                  "Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.",
                ),
              ),
            )}
          </GroupedSection>
          <GroupedSection title={m(msg("Auto-settle"))}>
            {toggle("sidebarAutoSettleOnMerge", m(msg("Auto-settle merged threads")), "")}
            <ToggleRow
              title={m(msg("Auto-settle inactive threads"))}
              description={
                settings.sidebarAutoSettleAfterDays === null
                  ? m(msg("Off"))
                  : m(
                      msg(
                        "{count, plural, one {After {count} day without activity.} other {After {count} days without activity.}}",
                        { count: settings.sidebarAutoSettleAfterDays },
                      ),
                    )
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
          <GroupedSection title={m(msg("Pull requests"))}>
            {toggle(
              "removeAgentCreditsOnMerge",
              m(msg("Remove agent credits when merging")),
              m(
                msg(
                  "Remove recognized agent credits from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.",
                ),
              ),
            )}
          </GroupedSection>
          <GroupedSection title={m(msg("Default branch"))}>
            {toggle(
              "defaultAutoPull",
              m(msg("Automatically pull")),
              m(msg("Keep the default branch current when there are no local changes.")),
            )}
          </GroupedSection>
          <GroupedSection title={m(msg("Clones"))}>
            {toggle(
              "ghqCloneLayout",
              m(msg("Clone into host folders")),
              m(
                msg("Clones go to {path} under the Add project folder, like {tool}.", {
                  path: "github.com/owner/repo",
                  tool: "ghq",
                }),
              ),
            )}
          </GroupedSection>
        </>
      ) : null}
      {page === "worktrees" ? (
        <>
          <GroupedSection title={m(msg("New worktrees"))}>
            {toggle(
              "newWorktreesStartFromOrigin",
              m(msg("Start from remote")),
              m(
                msg(
                  "Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.",
                ),
              ),
            )}
          </GroupedSection>
          {choices("worktreeSubmodules", m(msg("Worktree submodules")), SUBMODULE_CHOICES)}
          {choices("branchNamingMode", m(msg("Worktree branch naming")), BRANCH_NAMING_CHOICES)}
          <Note>
            {settings.branchNamePrefix
              ? m(
                  msg(
                    "Prefix: {prefix}. Edit the prefix and instructions in web or desktop Settings.",
                    { prefix: settings.branchNamePrefix },
                  ),
                )
              : m(msg("No prefix. Edit the prefix and instructions in web or desktop Settings."))}
          </Note>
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
  const m = useMessages();
  return (
    <>
      <GroupedSection title={m(msg("Manage environments"))}>
        {props.targets.map((target) => (
          <GroupedRow
            key={target.environmentId}
            icon="server.rack"
            title={target.label}
            detail={m(msg("Server and provider updates"))}
            chevron
            onPress={() => props.onOpenEnvironment(target.environmentId)}
          />
        ))}
      </GroupedSection>
      <GroupedSection title={m(msg("Updates"))}>
        {props.toggle(
          "enableProviderUpdateChecks",
          m(msg("Check provider updates")),
          m(
            msg(
              "Check installed provider CLIs for newer versions and fetch model catalog updates. When off, new models may not appear.",
            ),
          ),
        )}
        {props.toggle(
          "continueThreadsAfterServerUpdate",
          m(msg("Continue after restart")),
          m(msg("Resume interrupted threads after an update or restart.")),
        )}
        {props.toggle(
          "keepAwakeWhileAgentsWork",
          m(msg("Keep awake while agents work")),
          m(
            msg(
              "Stop the computer from sleeping while agents work. Closing a laptop lid still sleeps it.",
            ),
          ),
        )}
      </GroupedSection>
    </>
  );
}
