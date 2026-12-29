import { msg, useGT, useMessages } from "gt-react";
import { lazy, Suspense } from "react";

import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { SETTINGS_DEVICE_ONLY_PATHS } from "../settings/SettingsScopeSentence";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";

const GeneralSettingsPanel = lazy(() =>
  import("../settings/SettingsPanels").then((m) => ({ default: m.GeneralSettingsPanel })),
);
const AppearanceSettingsPanel = lazy(() =>
  import("../settings/AppearanceSettingsPanel").then((m) => ({
    default: m.AppearanceSettingsPanel,
  })),
);
const ChatSettingsPanel = lazy(() =>
  import("../settings/SettingsPanels").then((m) => ({ default: m.ChatSettingsPanel })),
);
const DiffsSettingsPanel = lazy(() =>
  import("../settings/SettingsPanels").then((m) => ({ default: m.DiffsSettingsPanel })),
);
const ThreadsSettingsPanel = lazy(() =>
  import("../settings/SettingsPanels").then((m) => ({ default: m.ThreadsSettingsPanel })),
);
const AboutSettingsPanel = lazy(() =>
  import("../settings/SettingsPanels").then((m) => ({ default: m.AboutSettingsPanel })),
);
const MessagingSettingsPanel = lazy(() =>
  import("../settings/TeamRelaySettings").then((m) => ({ default: m.MessagingSettingsPanel })),
);
const KeybindingsSettingsPanel = lazy(() =>
  import("../settings/KeybindingsSettings").then((m) => ({ default: m.KeybindingsSettingsPanel })),
);
const LabsSettingsPanel = lazy(() =>
  import("../settings/LabsSettingsPanel").then((m) => ({ default: m.LabsSettingsPanel })),
);
const ConnectionsSettings = lazy(() =>
  import("../settings/ConnectionsSettings").then((m) => ({ default: m.ConnectionsSettings })),
);
const ProjectsSettings = lazy(() =>
  import("../settings/ProjectsSettings").then((m) => ({ default: m.ProjectsSettings })),
);
const ProviderSettingsPanel = lazy(() =>
  import("../settings/ScopedProviderSettingsPanel").then((m) => ({
    default: m.ScopedProviderSettingsPanel,
  })),
);
const ToolsSettingsPanel = lazy(() =>
  import("../settings/ToolsSettingsPanel").then((m) => ({ default: m.ToolsSettingsPanel })),
);
const BrowserSettingsPanel = lazy(() =>
  import("../settings/IntegrationsSettings").then((m) => ({ default: m.BrowserSettingsPanel })),
);
const DevicesSettingsPanel = lazy(() =>
  import("../settings/IntegrationsSettings").then((m) => ({ default: m.DevicesSettingsPanel })),
);
const ScheduledTasksSettings = lazy(() =>
  import("../settings/ScheduledTasksSettings").then((m) => ({ default: m.ScheduledTasksSettings })),
);
const SourceControlSettingsPanel = lazy(() =>
  import("../settings/SourceControlSettings").then((m) => ({
    default: m.SourceControlSettingsPanel,
  })),
);
const WorktreesSettingsPanel = lazy(() =>
  import("../settings/WorktreesSettings").then((m) => ({ default: m.WorktreesSettingsPanel })),
);
const VoiceSettingsPanel = lazy(() =>
  import("../settings/VoiceSettingsPanel").then((m) => ({ default: m.VoiceSettingsPanel })),
);
const SnapShotSettings = lazy(() =>
  import("../settings/SnapShotSettings").then((m) => ({ default: m.SnapShotSettings })),
);
const TandemSettingsPanel = lazy(() =>
  import("../settings/TandemSettingsPanel").then((m) => ({ default: m.TandemSettingsPanel })),
);
const SecretsSettingsPanel = lazy(() =>
  import("../settings/SecretsSettings").then((m) => ({ default: m.SecretsSettingsPanel })),
);
const ArchivedThreadsPanel = lazy(() =>
  import("../settings/ArchivedThreadsPanel").then((m) => ({ default: m.ArchivedThreadsPanel })),
);
const DiagnosticsSettingsPanel = lazy(() =>
  import("../settings/DiagnosticsSettings").then((m) => ({ default: m.DiagnosticsSettingsPanel })),
);
const IntegrationsSettingsPanel = lazy(() =>
  import("../settings/PersonalSlackSettings").then((m) => ({
    default: m.IntegrationsSettingsPanel,
  })),
);
const OpenSourceLicensesPanel = lazy(() =>
  import("../settings/OpenSourceLicenses").then((m) => ({ default: m.OpenSourceLicensesPanel })),
);

const QUICK_SETTINGS_SECTIONS = [
  { id: "general", label: msg("General") },
  { id: "ping", label: msg("Ping") },
  { id: "appearance", label: msg("Appearance") },
  { id: "keybindings", label: msg("Keybindings") },
  { id: "connections", label: msg("Environments") },
  { id: "labs", label: msg("Labs") },
] as const;

const noop = () => {};

function renderSettingsSection(section: string) {
  switch (section) {
    case "appearance":
      return <AppearanceSettingsPanel />;
    case "chat":
      return <ChatSettingsPanel />;
    case "diffs":
      return <DiffsSettingsPanel />;
    case "threads":
      return <ThreadsSettingsPanel />;
    case "about":
      return <AboutSettingsPanel />;
    case "ping":
    case "messaging":
      return <MessagingSettingsPanel />;
    case "keybindings":
      return <KeybindingsSettingsPanel />;
    case "labs":
    case "beta":
      return <LabsSettingsPanel />;
    case "connections":
      return <ConnectionsSettings view="environments" />;
    case "access":
      return <ConnectionsSettings view="access" />;
    case "projects":
      return <ProjectsSettings />;
    case "providers":
      return <ProviderSettingsPanel />;
    case "tools":
      return <ToolsSettingsPanel />;
    case "browser":
      return <BrowserSettingsPanel />;
    case "integrations":
      return <IntegrationsSettingsPanel />;
    case "devices":
      return <DevicesSettingsPanel />;
    case "scheduled-tasks":
      return <ScheduledTasksSettings />;
    case "source-control":
      return <SourceControlSettingsPanel />;
    case "worktrees":
      return <WorktreesSettingsPanel />;
    case "voice":
      return <VoiceSettingsPanel />;
    case "snap-shot":
      return <SnapShotSettings />;
    case "tandem":
      return <TandemSettingsPanel />;
    case "secrets":
      return <SecretsSettingsPanel />;
    case "archived":
      return <ArchivedThreadsPanel />;
    case "diagnostics":
      return <DiagnosticsSettingsPanel />;
    case "open-source-licenses":
      return <OpenSourceLicensesPanel />;
    case "general":
    default:
      return <GeneralSettingsPanel />;
  }
}

/** Renders Settings inline inside a workspace split pane without opening AppRouteModal. */
export function EmbeddedSettingsPane({
  section,
  onSelectSection,
}: {
  readonly section: string;
  readonly onSelectSection: (section: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const pathname = `/settings/${section || "general"}`;

  return (
    <SettingsScopeProvider
      search={{}}
      singleEnvironment={
        pathname === "/settings/providers" ||
        pathname === "/settings/secrets" ||
        pathname === "/settings/tools"
      }
      deviceOnly={SETTINGS_DEVICE_ONLY_PATHS.has(pathname)}
      onChange={noop}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <nav
          aria-label={gt`Settings sections`}
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/60 px-3 py-1.5"
        >
          {QUICK_SETTINGS_SECTIONS.map((item) => (
            <Button
              key={item.id}
              size="xs"
              variant={
                section === item.id || (item.id === "ping" && section === "messaging")
                  ? "secondary"
                  : "ghost"
              }
              onClick={() => onSelectSection(item.id)}
            >
              {messages(item.label)}
            </Button>
          ))}
        </nav>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <Suspense
            fallback={
              <div className="grid gap-3 p-6">
                <Skeleton className="h-8 w-48" />
                <Skeleton className="h-24 w-full" />
              </div>
            }
          >
            {renderSettingsSection(section)}
          </Suspense>
        </div>
      </div>
    </SettingsScopeProvider>
  );
}
