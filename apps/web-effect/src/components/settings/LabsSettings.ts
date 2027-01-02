import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { msg } from "gt-i18n";
import {
  hiddenSettingInUse,
  hiddenSettingsTitle,
  hiddenSettingsVisible,
} from "@t3tools/client-runtime/hidden-settings";
import type { ServerSettings } from "@t3tools/contracts/settings";

import type { CoreServerState } from "../../domain/settings/CoreSettingsDomain.ts";
import {
  CoreFormMessage,
  makeCoreSettingsForm,
  setClient,
  setServer,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { isElectron } from "../../lib/desktop.ts";
import {
  Alert,
  AlertDescription,
  AlertLayout,
  AlertTitle,
  Button,
  LucideIcon,
  Settings,
  Switch,
} from "../../ui/index.ts";
import { TriangleAlert, X } from "lucide";

// Port of apps/web/src/components/settings/LabsSettingsPanel.tsx. /settings/beta redirects here.

type BooleanServerKey =
  | "threadGroupsEnabled"
  | "guestSharingEnabled"
  | "workflowsEnabled"
  | "deleteOldToolCalls"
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

/** apps/web's LabsNotice: a warning over the settings until this device dismisses it. */
function LabsNotice(h: CoreFormH, m: CoreFormContext["m"]) {
  return Alert(h, { variant: "warning", size: "lg" }).children(
    AlertLayout(h, {
      alignment: "first-line",
      icon: LucideIcon(h, TriangleAlert),
      content: [
        AlertTitle(h).children(m(msg("These are EXPERIMENTAL features."))),
        AlertDescription(h).children(
          m(msg("Things here can break, change and disappear at any point")),
        ),
      ],
      action: Button(h, {
        variant: "ghost-muted",
        size: "icon-xs",
        onPress: setClient({ labsWarningAccepted: true }),
      })
        .attr("aria-label", m(msg("Dismiss")))
        .children(LucideIcon(h, X)),
    }),
  );
}

function LabsSettingsView(h: CoreFormH, context: CoreFormContext) {
  return [
    context.client.labsWarningAccepted ? null : LabsNotice(h, context.m),
    ...LabsSettingsContent(h, context),
  ];
}

function LabsSettingsContent(
  h: CoreFormH,
  { m, client, server, model, props, cloudAuthStatus }: CoreFormContext,
) {
  const settings = server?.settings ?? null;
  const layers = (key: Exclude<keyof ServerSettings, "projectSettingsOverrides">) =>
    InheritanceBadge(h, m, props, settings, key);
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
          id: "thread-groups",
          title: settingTitle("thread-groups", m),
          badge: layers("threadGroupsEnabled"),
          disabled: unavailable,
          description: m(msg("Group related threads together in the sidebar.")),
          control: ServerSwitch(
            h,
            server,
            "threadGroupsEnabled",
            m(msg("Thread groups")),
            model.savingServer,
          ),
        }),
        Settings.Row(h, {
          id: "broadcast-mode",
          title: settingTitle("broadcast-mode", m),
          description: m(msg("Mask emails, IP addresses, and API keys on screen.")),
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
              description: m(
                msg("Open any thread in its own window from the header or right-click menu."),
              ),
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
                msg("Let guests watch and suggest messages. Sign in to T3 Connect to enable."),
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
              description: m(msg("Let guests watch and suggest messages.")),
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
            msg("Run workflows from this server's workflows folder via the command palette."),
          ),
          control: ServerSwitch(
            h,
            server,
            "workflowsEnabled",
            m(msg("Workflows")),
            model.savingServer,
          ),
        }),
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
        server?.deleteOldToolCalls
          ? Settings.Row(h, {
              id: "delete-old-tool-calls",
              title: settingTitle("delete-old-tool-calls", m),
              badge: layers("deleteOldToolCalls"),
              description: m(msg("Permanently delete outdated tool calls from old threads.")),
              control: ServerSwitch(
                h,
                server,
                "deleteOldToolCalls",
                m(msg("Delete old tool calls")),
                model.savingServer,
              ),
            })
          : null,
      ],
    }),
    HiddenSettingsSection(h, m, client, props.captainsEnabled === true),
  ];
}

/**
 * apps/web's hidden Labs section, shown once its phrase is typed into settings search, or while a
 * setting in it is on so there stays a way to turn it off.
 */
function HiddenSettingsSection(
  h: CoreFormH,
  m: CoreFormContext["m"],
  client: CoreFormContext["client"],
  captainsEnabled: boolean,
) {
  const hidden = { ...client, captainsEnabled };
  if (!hiddenSettingsVisible(hidden)) return null;
  return Settings.Section(h, {
    id: "hidden-settings",
    title: m(hiddenSettingsTitle),
    headerAction: hiddenSettingInUse(hidden)
      ? null
      : Button(h, {
          size: "xs",
          variant: "ghost-muted",
          onPress: setClient({ hiddenSettingsUnlocked: false }),
        }).children(m(msg("Hide again"))),
    children: [
      Settings.Row(h, {
        id: "fold-background-updates",
        title: settingTitle("fold-background-updates", m),
        description: m(msg("Collapse short subagent and PR updates once a newer reply arrives.")),
        control: Switch(h, {
          checked: client.foldBackgroundUpdates,
          label: m(msg("Fold background updates")),
          onToggle: setClient({ foldBackgroundUpdates: !client.foldBackgroundUpdates }),
        }),
      }),
    ],
  });
}

export const LabsSettings = makeCoreSettingsForm({
  name: "LabsSettings",
  server: true,
  cloudAuth: hasCloudPublicConfig(),
  view: LabsSettingsView,
});
