import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { msg } from "gt-i18n";
import {
  AgentFeedbackMode,
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  MAX_WORKFLOW_SKIPPED_RUNS_KEPT,
  type ServerSettings,
} from "@t3tools/contracts";

import type { CoreServerState } from "../../domain/settings/CoreSettingsDomain.ts";
import {
  CoreFormMessage,
  makeCoreSettingsForm,
  setClient,
  setServer,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { InlineLinks } from "./CoreSettingsUi.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { AGENT_FEEDBACK_MODE_LABELS, InheritanceBadge } from "./DataSettingInheritance.ts";
import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { isElectron } from "../../lib/desktop.ts";
import { Button, Input, LucideIcon, Settings, Switch } from "../../ui/index.ts";
import { FlaskConical } from "lucide";

// Port of apps/web/src/components/settings/LabsSettingsPanel.tsx. /settings/beta redirects here.

const AGENT_FEEDBACK_MODE_DESCRIPTIONS: Record<AgentFeedbackMode, string> = {
  off: msg("Agents send no feedback to the T3 team."),
  "on-request": msg(
    "When you ask, agents show you a short report about T3 Code and send it to the T3 team if you approve.",
  ),
  auto: msg(
    "Agents also report T3 Code problems they hit on their own, such as a T3 tool that failed.",
  ),
};

function SectionLink(h: CoreFormH, section: string, label: string) {
  return h.button
    .attr("type", "button")
    .class("cursor-pointer underline underline-offset-2 [font:inherit]")
    .on("click", CoreFormMessage.PressedOpenSection({ section }))
    .children(label);
}

type BooleanServerKey =
  | "threadGroupsEnabled"
  | "guestSharingEnabled"
  | "workflowsEnabled"
  | "mcpGatewayEnabled"
  | "simlockDeviceHostsEnabled"
  | "fastWorktreeCheckout"
  | "backgroundCompactionEnabled";

function ServerSwitch(
  h: CoreFormH,
  server: CoreServerState | null,
  key: BooleanServerKey,
  label: string,
  savingServer: boolean,
) {
  const checked = server?.settings[key] === true;
  return Switch(h, {
    checked,
    label,
    disabled: server === null || savingServer,
    onToggle: setServer({ [key]: !checked }),
  });
}

/** apps/web's LabsWarning: shown once per device, over the settings, before any can be changed. */
function LabsWarning(h: CoreFormH, m: CoreFormContext["m"]) {
  return h.div
    .class(
      "absolute inset-0 flex items-center-safe justify-center overflow-y-auto scrollbar-gutter-both bg-background/40 px-4 py-10",
    )
    .children(
      h.section
        .attr("role", "dialog")
        .attr("aria-labelledby", "labs-warning-title")
        .attr("aria-describedby", "labs-warning-description")
        .class("dialog-glass w-full max-w-md rounded-2xl border p-6")
        .children(
          LucideIcon(h, FlaskConical, { size: 24 }).attr("class", "text-muted-foreground"),
          h.h2
            .attr("id", "labs-warning-title")
            .class("mt-4 text-lg leading-tight font-semibold")
            .children(m(msg("Labs features are not stable"))),
          h.div
            .attr("id", "labs-warning-description")
            .class("mt-2 space-y-2 text-sm text-muted-foreground")
            .children(
              h.p.children(
                m(
                  msg(
                    "Everything in Labs is still being built. Features here can change, break, or go away in any update, and some act on your threads and machines.",
                  ),
                ),
              ),
              h.p.children(
                m(
                  msg(
                    "Turn on only what you want to try. You can turn any of them off here later.",
                  ),
                ),
              ),
            ),
          h.div.class("mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end").children(
            Button(h, {
              variant: "outline",
              onPress: CoreFormMessage.PressedOpenSection({ section: "general" }),
            }).children(m(msg("Go back"))),
            Button(h, { onPress: setClient({ labsWarningAccepted: true }) })
              .attr("autofocus", "")
              .children(m(msg("I understand"))),
          ),
        ),
    );
}

function LabsSettingsView(h: CoreFormH, context: CoreFormContext) {
  if (context.client.labsWarningAccepted) return LabsSettingsContent(h, context);
  return [
    h.div
      .class("relative flex min-h-0 flex-1 flex-col")
      .children(
        h.div
          .attr("inert", "")
          .attr("aria-hidden", "true")
          .class("flex min-h-0 flex-1 flex-col opacity-40 blur-xs")
          .children(LabsSettingsContent(h, context)),
        LabsWarning(h, context.m),
      ),
  ];
}

function LabsSettingsContent(
  h: CoreFormH,
  { m, client, server, model, props, cloudAuthStatus }: CoreFormContext,
) {
  const settings = server?.settings ?? null;
  const layers = (key: Exclude<keyof ServerSettings, "projectSettingsOverrides">) =>
    InheritanceBadge(h, m, props, settings, key);
  const kept = settings?.workflowSkippedRunsKept ?? DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT;
  const keptDraft = model.drafts["workflow-skipped-runs"] ?? String(kept);
  const unavailable = server === null;
  return [
    model.serverError
      ? h.p
          .class("px-3 text-xs text-muted-foreground sm:px-4")
          .children(m(msg("Connect an environment to change its settings.")))
      : null,
    Settings.Section(h, {
      id: "beta",
      title: m(msg("Beta")),
      children: [
        Settings.Row(h, {
          id: "boring-sidebar",
          title: settingTitle("boring-sidebar", m),
          description: m(
            msg(
              "Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.",
            ),
          ),
          control: Switch(h, {
            checked: client.boringSidebarEnabled,
            label: m(msg("Boring sidebar (group by project)")),
            onToggle: setClient({ boringSidebarEnabled: !client.boringSidebarEnabled }),
          }),
          children: client.boringSidebarEnabled
            ? [
                h.div.class("mt-2 mb-2 border-l-2 border-border ps-3").children(
                  Settings.Row(h, {
                    id: "boring-sidebar-multiline",
                    title: settingTitle("boring-sidebar-multiline", m),
                    description: m(
                      msg(
                        "Show folder threads on two lines: the title, then the branch, pull request, and agent.",
                      ),
                    ),
                    control: Switch(h, {
                      checked: client.boringSidebarMultilineRows,
                      label: m(msg("Two-line folder rows")),
                      onToggle: setClient({
                        boringSidebarMultilineRows: !client.boringSidebarMultilineRows,
                      }),
                    }),
                  }),
                ),
              ]
            : [],
        }),
        Settings.Row(h, {
          id: "thread-groups",
          title: settingTitle("thread-groups", m),
          badge: layers("threadGroupsEnabled"),
          disabled: unavailable,
          description: m(
            msg(
              "In the sidebar, choose Add to group… or Move to group… (under Organize if shown). Forks and agent-started threads join automatically. Subagents stay separate.",
            ),
          ),
          control: ServerSwitch(
            h,
            server,
            "threadGroupsEnabled",
            m(msg("Thread groups")),
            model.savingServer,
          ),
        }),
        Settings.Row(h, {
          id: "thread-group-tint",
          title: settingTitle("thread-group-tint", m),
          description: m(msg("Tint a thread group and its threads with the group's icon color.")),
          control: Switch(h, {
            checked: client.sidebarThreadGroupTint,
            label: m(msg("Group color background")),
            onToggle: setClient({ sidebarThreadGroupTint: !client.sidebarThreadGroupTint }),
          }),
        }),
        Settings.Row(h, {
          id: "broadcast-mode",
          title: settingTitle("broadcast-mode", m),
          description: m(
            msg(
              "Hide detected emails, IP addresses and API keys on screen. Some details may still be visible. Sent and copied text stays unchanged.",
            ),
          ),
          control: Switch(h, {
            checked: client.broadcastMode,
            label: settingTitle("broadcast-mode", m),
            onToggle: setClient({ broadcastMode: !client.broadcastMode }),
          }),
        }),
        isElectron
          ? Settings.Row(h, {
              id: "thread-popout-windows",
              title: settingTitle("thread-popout-windows", m),
              description: m(msg("Right-click a thread to open it in its own window.")),
              control: Switch(h, {
                checked: client.threadPopoutWindowsEnabled,
                label: m(msg("Thread pop-out windows")),
                onToggle: setClient({
                  threadPopoutWindowsEnabled: !client.threadPopoutWindowsEnabled,
                }),
              }),
            })
          : null,
        // Signed out of T3 Connect, the row offers to sign in instead of its switch.
        cloudAuthStatus === "signed-out"
          ? Settings.Row(h, {
              id: "guest-links",
              title: settingTitle("guest-links", m),
              description: m(
                msg(
                  "Share a thread with a guest who watches it live in a browser and sends messages you approve. Sign in to T3 Connect to use guest links.",
                ),
              ),
              control: Button(h, {
                size: "sm",
                variant: "outline",
                onPress: CoreFormMessage.PressedCloudSignIn(),
              }).children(m(msg("Sign in"))),
            })
          : Settings.Row(h, {
              id: "guest-links",
              title: settingTitle("guest-links", m),
              badge: layers("guestSharingEnabled"),
              disabled: unavailable,
              description: InlineLinks(
                m,
                (slot) =>
                  msg`Share a thread with a guest who watches it live in a browser and sends messages you approve. Needs T3 Connect: sign in and link this machine in ${{ access: slot.access }}. Turning it off stops every guest link.`,
                { access: SectionLink(h, "access", m(msg("Sharing & access"))) },
              ),
              control: ServerSwitch(
                h,
                server,
                "guestSharingEnabled",
                m(msg("Guest links")),
                model.savingServer,
              ),
            }),
        Settings.Row(h, {
          id: "workflows-beta",
          title: settingTitle("workflows-beta", m),
          badge: layers("workflowsEnabled"),
          disabled: unavailable,
          description: m(
            msg(
              "Run multi-step workflows from files in the workflows folder of this server's T3 home. Open them from the command palette. While off, nothing in that folder runs; runs wait until it is on again.",
            ),
          ),
          control: ServerSwitch(
            h,
            server,
            "workflowsEnabled",
            m(msg("Workflows")),
            model.savingServer,
          ),
        }),
        settings?.workflowsEnabled
          ? Settings.Row(h, {
              id: "workflow-skipped-runs",
              title: settingTitle("workflow-skipped-runs", m),
              badge: layers("workflowSkippedRunsKept"),
              description: m(
                msg(
                  "How many skipped runs each workflow keeps in its history. Older skipped runs are deleted; runs that did something are always kept.",
                ),
              ),
              reset:
                kept !== DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset skipped runs kept to default")),
                      onPress: setServer({
                        workflowSkippedRunsKept: DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
                      }),
                    })
                  : null,
              control: Input(h, {
                value: keptDraft,
                onUpdate: (value) =>
                  CoreFormMessage.UpdatedDraft({ id: "workflow-skipped-runs", value }),
                size: "sm",
                width: "w-24",
              })
                .attr("type", "number")
                .attr("min", "0")
                .attr("max", String(MAX_WORKFLOW_SKIPPED_RUNS_KEPT))
                .attr("aria-label", m(msg("Skipped runs kept")))
                .on("change", ({ value }) => {
                  const next = Number(value);
                  return Number.isInteger(next) &&
                    next >= 0 &&
                    next <= MAX_WORKFLOW_SKIPPED_RUNS_KEPT &&
                    next !== kept
                    ? setServer({ workflowSkippedRunsKept: next })
                    : undefined;
                }),
            })
          : null,
        Settings.Row(h, {
          id: "background-compaction-beta",
          title: settingTitle("background-compaction-beta", m),
          badge: layers("backgroundCompactionEnabled"),
          disabled: unavailable,
          description: m(backgroundCompactionDescription),
          control: ServerSwitch(
            h,
            server,
            "backgroundCompactionEnabled",
            m(msg("Background compaction")),
            model.savingServer,
          ),
        }),
        Settings.Row(h, {
          id: "mcp-gateway-beta",
          title: settingTitle("mcp-gateway-beta", m),
          badge: layers("mcpGatewayEnabled"),
          disabled: unavailable,
          description: m(
            msg(
              "Agents reach HTTP MCP servers through T3 Code, which signs them in and keeps the sign-in out of the agent's config. Servers signed in elsewhere sign in again here. Open threads switch over when their agent restarts.",
            ),
          ),
          control: ServerSwitch(
            h,
            server,
            "mcpGatewayEnabled",
            m(msg("MCP gateway")),
            model.savingServer,
          ),
        }),
        Settings.Row(h, {
          id: "simlock-hosts",
          title: settingTitle("simlock-hosts", m),
          badge: layers("simlockDeviceHostsEnabled"),
          disabled: unavailable,
          description: InlineLinks(
            m,
            (slot) =>
              msg`Let the Device panel lease simulators and emulators from your own ${{ simlock: slot.simlock }} pool, added in ${{ devices: slot.devices }}. An alpha that may change or break. T3 Code never installs Simlock.`,
            {
              simlock: h.a
                .attr("href", "https://incubator.callstack.com/simlock/")
                .attr("target", "_blank")
                .attr("rel", "noreferrer")
                .class("underline underline-offset-2")
                .children("Simlock"),
              devices: SectionLink(h, "devices", m(msg("Devices"))),
            },
          ),
          control: ServerSwitch(
            h,
            server,
            "simlockDeviceHostsEnabled",
            m(msg("Simlock device hosts")),
            model.savingServer,
          ),
        }),
        server?.fastWorktreeCheckout
          ? Settings.Row(h, {
              id: "worktree-fast-checkout",
              title: settingTitle("worktree-fast-checkout", m),
              badge: layers("fastWorktreeCheckout"),
              description: m(
                msg(
                  "On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
                ),
              ),
              control: ServerSwitch(
                h,
                server,
                "fastWorktreeCheckout",
                m(msg("Fast worktree checkout")),
                model.savingServer,
              ),
            })
          : null,
        server?.agentFeedback && settings
          ? Settings.Row(h, {
              id: "agent-feedback",
              title: settingTitle("agent-feedback", m),
              badge: layers("agentFeedback"),
              description: m(AGENT_FEEDBACK_MODE_DESCRIPTIONS[settings.agentFeedback.mode]),
              control: SettingsSelect(h, {
                key: "agent-feedback",
                value: settings.agentFeedback.mode,
                label: m(msg("Agent feedback")),
                disabled: model.savingServer,
                options: AgentFeedbackMode.literals.map((mode) => ({
                  value: mode,
                  label: m(AGENT_FEEDBACK_MODE_LABELS[mode]),
                })),
                onChange: (value) => {
                  const mode = AgentFeedbackMode.literals.find((candidate) => candidate === value);
                  return mode ? setServer({ agentFeedback: { mode } }) : undefined;
                },
                width: "w-full sm:w-40",
              }),
            })
          : null,
      ],
    }),
  ];
}

export const LabsSettings = makeCoreSettingsForm({
  name: "LabsSettings",
  server: true,
  cloudAuth: hasCloudPublicConfig(),
  view: LabsSettingsView,
});
