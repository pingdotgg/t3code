import type { Html } from "@effect/ui/html";

import { ChatSettings } from "./ChatSettings.ts";
import { DiffsSettings } from "./DiffsSettings.ts";
import { VoiceSettings } from "./VoiceSettings.ts";
import { LabsSettings } from "./LabsSettings.ts";
import { OpenSourceLicensesSettings } from "./OpenSourceLicensesSettings.ts";
import { ConnectionsSettings } from "./ConnectionsSettings.ts";
import { AccessSettings } from "./AccessSettings.ts";
import { DevicesSettings } from "./DevicesSettings.ts";
import { SecretsSettings } from "./SecretsSettings.ts";
import { SourceControlSettings } from "./SourceControlSettings.ts";
import { BrowserSettings } from "./BrowserSettings.ts";
import { SnapShotSettings } from "./SnapShotSettings.ts";
import { ThreadsSettings } from "./ThreadsSettings.ts";
import { WorktreesSettings } from "./WorktreesSettings.ts";
import { MaintenanceSettings } from "./MaintenanceSettings.ts";
import { ProvidersSettingsNoDeps } from "./ProvidersSettings.ts";
import { ProjectsSettings } from "./ProjectsSettings.ts";
import { ArchivedSettings } from "./ArchivedSettings.ts";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings.ts";
import { DiagnosticsSettings } from "./DiagnosticsSettings.ts";
import type { SettingsSectionProps } from "./SettingsSectionProps.ts";

export function renderRegisteredSettingsSection<Msg>(
  h: Html.H<Msg>,
  id: string,
  props: SettingsSectionProps,
) {
  switch (id) {
    case "chat":
      return ChatSettings(h, { props });
    case "diffs":
      return DiffsSettings(h, { props });
    case "voice":
      return VoiceSettings(h, { props });
    case "labs":
      return LabsSettings(h, { props });
    case "open-source-licenses":
      return OpenSourceLicensesSettings(h, { props });
    case "connections":
      return ConnectionsSettings(h, { props });
    case "access":
      return AccessSettings(h, { props });
    case "devices":
      return DevicesSettings(h, { props });
    case "secrets":
      return SecretsSettings(h, { props });
    case "source-control":
      return SourceControlSettings(h, { props });
    case "browser":
      return BrowserSettings(h, { props });
    case "snap-shot":
      return SnapShotSettings(h, { props });
    case "threads":
      return ThreadsSettings(h, { props });
    case "worktrees":
      return WorktreesSettings(h, { props });
    case "maintenance":
      return MaintenanceSettings(h, { props });
    case "providers":
      return ProvidersSettingsNoDeps(h, { props });
    case "projects":
      return ProjectsSettings(h, { props });
    case "archived":
      return ArchivedSettings(h, { props });
    case "scheduled-tasks":
      return ScheduledTasksSettings(h, { props });
    case "diagnostics":
      return DiagnosticsSettings(h, { props });
    default:
      return null;
  }
}
