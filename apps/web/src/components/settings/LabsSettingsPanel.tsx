import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useAuth } from "@clerk/react";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { firstManagedDenial, usePrimaryManagedPolicy } from "~/state/managedPolicy";

/** Features still settling in. */
export function LabsSettingsPanel() {
  const gt = useGT();
  return (
    <SettingsPageContainer>
      <SettingsSection id="beta" title={gt("Beta")}>
        <InFlightPanelRow />
        <BoringSidebarRow />
        <ScheduledTaskQuickAddRow />
        {/* Clerk is only mounted when this build has T3 Connect. */}
        {hasCloudPublicConfig() ? <GuestLinksRowWithSignIn /> : <GuestLinksRow />}
        <LinkedEnvironmentsRow />
        <WorkflowsRow />
        <BotSaveProcedureRow />
        <BotDeliverablesRow />
        <BotEventConnectorRow />
        <BotMemoryProvenanceRow />
        <BotUnattendedProfileRow />
        <BotDowntimeRecoveryRow />
        <BotVerificationEvidenceRow />
        <BotRunReportsRow />
        <PromptSuggestionsRow />
        <SimlockHostsRow />
        <FastWorktreeCheckoutRow />
        <BotExceptionsInboxRow />
        <DecisionCardsRow />
        <BotMemoryMarkdownEditorRow />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function ScheduledTaskQuickAddRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("scheduled-task-quick-add")}
      description={gt(
        'Show a quick-add field in the scheduled task editor that fills the draft from plain English or Romanian, such as "every Monday at 9" or "în fiecare luni la 9". It never saves by itself.',
      )}
      control={
        <Switch
          checked={settings.scheduledTaskQuickAddEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ scheduledTaskQuickAddEnabled: Boolean(checked) })
          }
          aria-label={gt("Scheduled task quick add")}
        />
      }
    />
  );
}

function InFlightPanelRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("in-flight-panel")}
      description={gt(
        "Show a read-only panel of running, waiting, and needs-you bot runs and threads already loaded in this client, on the Bots and Workflows pages. It makes no extra requests, and clearing rows is local and reversible.",
      )}
      control={
        <Switch
          checked={settings.inFlightPanelEnabled}
          onCheckedChange={(checked) => updateSettings({ inFlightPanelEnabled: Boolean(checked) })}
          aria-label={gt("In-flight panel")}
        />
      }
    />
  );
}

function BoringSidebarRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar")}
      description={gt(
        "Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.",
      )}
      control={
        <Switch
          checked={settings.boringSidebarEnabled}
          onCheckedChange={(checked) => updateSettings({ boringSidebarEnabled: Boolean(checked) })}
          aria-label={gt("Boring sidebar (group by project)")}
        />
      }
    >
      {settings.boringSidebarEnabled ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <BoringSidebarMultilineRow />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function BoringSidebarMultilineRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("boring-sidebar-multiline")}
      className="px-0 py-2 sm:px-0"
      description={gt(
        "Show folder threads on two lines: the title, then the branch, pull request, and agent.",
      )}
      control={
        <Switch
          checked={settings.boringSidebarMultilineRows}
          onCheckedChange={(checked) =>
            updateSettings({ boringSidebarMultilineRows: Boolean(checked) })
          }
          aria-label={gt("Two-line folder rows")}
        />
      }
    />
  );
}

function DecisionCardsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("decision-cards")}
      description={gt(
        "Show approval and decision cards inside finished assistant messages. Choices are conversation replies only and never grant tool permissions.",
      )}
      control={
        <Switch
          checked={settings.decisionCardsEnabled}
          onCheckedChange={(checked) => updateSettings({ decisionCardsEnabled: Boolean(checked) })}
          aria-label={gt("Decision cards")}
        />
      }
    />
  );
}

function BotMemoryMarkdownEditorRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("bot-memory-markdown-editor")}
      description={gt(
        "Edit bot MEMORY.md as structured Markdown with block and preview modes. Off uses the plain text field.",
      )}
      control={
        <Switch
          checked={settings.botMemoryMarkdownEditorEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ botMemoryMarkdownEditorEnabled: Boolean(checked) })
          }
          aria-label={gt("Markdown memory editor")}
        />
      }
    />
  );
}

/** Signed out of T3 Connect, the row offers to sign in instead of its switch. */
function GuestLinksRowWithSignIn() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const { isSignedIn } = useAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  // `isSignedIn` is undefined until Clerk loads.
  if (isSignedIn !== false) return <GuestLinksRow />;
  return (
    <SettingsRow
      {...searchableSetting("guest-links")}
      description={gt(
        "Share a thread with a guest who watches it live in a browser and sends messages you approve. Sign in to T3 Connect to use guest links.",
      )}
      control={
        <Button size="sm" variant="outline" onClick={openAuthPrompt}>
          <T>Sign in</T>
        </Button>
      }
    />
  );
}

function GuestLinksRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  const messages = useMessages();
  const scope = useOptionalSettingsScope();
  const primaryPolicy = usePrimaryManagedPolicy();
  // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
  const connectDenial = firstManagedDenial(
    scope
      ? scope.connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy)
      : [primaryPolicy],
    (policy) => managedCapabilityDenial(policy, "connect", messages),
  );
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("guest-links")}
      settingKeys={["guestSharingEnabled"]}
      // Turning guest links off still works without T3 Connect.
      managed={settings.guestSharingEnabled ? undefined : connectDenial}
      description={
        <T>
          Share a thread with a guest who watches it live in a browser and sends messages you
          approve. Needs T3 Connect: sign in and link this machine in{" "}
          <Link to="/settings/access" className="underline underline-offset-2">
            Sharing & access
          </Link>
          . Turning it off stops every guest link.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["guestSharingEnabled"]}
          checked={settings.guestSharingEnabled}
          onCheckedChange={(checked) => updateSettings({ guestSharingEnabled: Boolean(checked) })}
          aria-label={gt("Guest links")}
        />
      }
    />
  );
}

function BotRunReportsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-run-reports")}
      settingKeys={["botRunReportsEnabled"]}
      description={gt(
        "Keep a structured report of every bot, scheduled task and workflow run on this server, with quiet nothing-new runs and a way to resume the exact run that needs you. Reports show on the Bots page.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["botRunReportsEnabled"]}
          checked={settings.botRunReportsEnabled}
          onCheckedChange={(checked) => updateSettings({ botRunReportsEnabled: Boolean(checked) })}
          aria-label={gt("Bot run reports")}
        />
      }
    />
  );
}

function LinkedEnvironmentsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("linked-environments-beta")}
      settingKeys={["linkedEnvironmentsEnabled"]}
      description={
        <T>
          Let agents here work on your other machines, and theirs here. Turn it on for each machine,
          then link them in{" "}
          <Link to="/settings/connections" className="underline underline-offset-2">
            Connections
          </Link>
          . While off, nothing new starts over a link; running tasks finish.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["linkedEnvironmentsEnabled"]}
          checked={settings.linkedEnvironmentsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ linkedEnvironmentsEnabled: Boolean(checked) })
          }
          aria-label={gt("Linked environments")}
        />
      }
    />
  );
}

function BotUnattendedProfileRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-unattended-profile")}
      settingKeys={["botUnattendedProfileEnabled"]}
      description={
        <T>
          Adds unattended-work guardrails to bot profiles: read-only integration access,
          least-privilege identity, and measurable run, duration, and concurrency limits.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["botUnattendedProfileEnabled"]}
          checked={settings.botUnattendedProfileEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ botUnattendedProfileEnabled: Boolean(checked) })
          }
          aria-label={gt("Unattended work profile")}
        />
      }
    />
  );
}

function BotDowntimeRecoveryRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-downtime-recovery")}
      settingKeys={["botDowntimeRecoveryEnabled"]}
      description={
        <T>
          After downtime, missed scheduled tasks are listed once in Scheduled tasks so you can
          resume the last occurrence by hand. Nothing ever replays a backlog on its own.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["botDowntimeRecoveryEnabled"]}
          checked={settings.botDowntimeRecoveryEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ botDowntimeRecoveryEnabled: Boolean(checked) })
          }
          aria-label={gt("Downtime recovery")}
        />
      }
    />
  );
}

function WorkflowsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("workflows-beta")}
      settingKeys={["workflowsEnabled"]}
      description={gt(
        "Run multi-step workflows from files in the workflows folder of this server's T3 home. Open them from the command palette. While off, nothing in that folder runs; runs wait until it is on again.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["workflowsEnabled"]}
          checked={settings.workflowsEnabled}
          onCheckedChange={(checked) => updateSettings({ workflowsEnabled: Boolean(checked) })}
          aria-label={gt("Workflows")}
        />
      }
    />
  );
}

function BotSaveProcedureRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-save-procedure")}
      settingKeys={["botSaveProcedureEnabled"]}
      description={gt(
        "Save a successful run as a reusable skill or a disabled routine draft. Undo removes what the save installed.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["botSaveProcedureEnabled"]}
          checked={settings.botSaveProcedureEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ botSaveProcedureEnabled: Boolean(checked) })
          }
          aria-label={gt("Save run as procedure")}
        />
      }
    />
  );
}

function BotDeliverablesRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-deliverables")}
      settingKeys={["botDeliverablesEnabled"]}
      description={gt(
        "Index what bots produce as versioned deliverables with provenance. They stay visible to the project; a signed link is a separate, revocable step.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["botDeliverablesEnabled"]}
          checked={settings.botDeliverablesEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ botDeliverablesEnabled: Boolean(checked) })
          }
          aria-label={gt("Bot deliverables")}
        />
      }
    />
  );
}

function BotEventConnectorRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-event-connector")}
      settingKeys={["botEventConnectorEnabled"]}
      description={gt(
        "Connect a GitHub repository's webhook events to a bot for read-only triage. The bot reviews issues, comments and pull requests; every external write needs approval.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["botEventConnectorEnabled"]}
          checked={settings.botEventConnectorEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ botEventConnectorEnabled: Boolean(checked) })
          }
          aria-label={gt("GitHub event connector")}
        />
      }
    />
  );
}

function BotMemoryProvenanceRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-memory-provenance")}
      settingKeys={["botMemoryProvenanceEnabled"]}
      description={gt(
        "Bots propose memory notes citing the run they came from instead of rewriting MEMORY.md themselves. A person reviews and accepts each note on the Bots page. SOUL.md is never modified automatically.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["botMemoryProvenanceEnabled"]}
          checked={settings.botMemoryProvenanceEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ botMemoryProvenanceEnabled: Boolean(checked) })
          }
          aria-label={gt("Bot memory provenance")}
        />
      }
    />
  );
}

function BotVerificationEvidenceRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-verification-evidence")}
      settingKeys={["botVerificationEvidenceEnabled"]}
      description={gt(
        "Verify pipeline work with evidence: deterministic checks run first, then an independent checker on a separate thread inspects the original request, cited sources and the exact artifact before a run can report verified. While off, verified pipelines stop instead of running.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["botVerificationEvidenceEnabled"]}
          checked={settings.botVerificationEvidenceEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ botVerificationEvidenceEnabled: Boolean(checked) })
          }
          aria-label={gt("Verification with evidence")}
        />
      }
    />
  );
}

function PromptSuggestionsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("prompt-suggestions-beta")}
      settingKeys={["promptSuggestionsEnabled"]}
      description={gt(
        "Show a predicted next message in the empty composer after a Claude or Codex turn. Tab uses it. Each is an extra cached request on your plan. Needs Codex 0.165+. Claude threads update on restart.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["promptSuggestionsEnabled"]}
          checked={settings.promptSuggestionsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ promptSuggestionsEnabled: Boolean(checked) })
          }
          aria-label={gt("Suggest next prompt")}
        />
      }
    />
  );
}

function SimlockHostsRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("simlock-hosts")}
      settingKeys={["simlockDeviceHostsEnabled"]}
      description={
        <T>
          Let the Device panel lease simulators and emulators from your own{" "}
          <a
            href="https://incubator.callstack.com/simlock/"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2"
          >
            Simlock
          </a>{" "}
          pool, added in{" "}
          <Link to="/settings/devices" className="underline underline-offset-2">
            Devices
          </Link>
          . An alpha that may change or break. SimplyCode never installs Simlock.
        </T>
      }
      control={
        <ScopedSwitch
          settingKeys={["simlockDeviceHostsEnabled"]}
          checked={settings.simlockDeviceHostsEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ simlockDeviceHostsEnabled: Boolean(checked) })
          }
          aria-label={gt("Simlock device hosts")}
        />
      }
    />
  );
}

/** Shows only when every machine in scope is a Mac, since only macOS servers honor it. */
function FastWorktreeCheckoutRow() {
  const searchableSetting = useSearchableSetting();
  const { scope, connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  if (
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    connectedEnvironments.length === 0 ||
    connectedEnvironments.some(
      (environment) =>
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout !== true,
    )
  )
    return null;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("worktree-fast-checkout")}
      settingKeys={["fastWorktreeCheckout"]}
      description={gt(
        "On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
      )}
      control={
        <ScopedSwitch
          settingKeys={["fastWorktreeCheckout"]}
          checked={settings.fastWorktreeCheckout}
          onCheckedChange={(checked) => updateSettings({ fastWorktreeCheckout: Boolean(checked) })}
          aria-label={gt("Fast worktree checkout")}
        />
      }
    />
  );
}

function BotExceptionsInboxRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("bot-exceptions-inbox")}
      description={gt(
        "One inbox on the Bots page for everything your bots need: questions, failures, and important deliveries, with reply, resume, and stop in place.",
      )}
      control={
        <Switch
          checked={settings.botExceptionsInboxEnabled}
          onCheckedChange={(checked) =>
            updateSettings({ botExceptionsInboxEnabled: Boolean(checked) })
          }
          aria-label={gt("Bot exceptions inbox")}
        />
      }
    />
  );
}
