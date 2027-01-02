import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Component from "effect/ui/Component";
import type * as Html from "effect/ui/html/Html";

import type { CoreFormEvents, CoreFormProps } from "./CoreSettingsForm.ts";
import type { SettingsSectionProps } from "./SettingsSectionProps.ts";

// Each page is its own chunk: the `import()` below is the only reference to its module, so the
// settings dialog loads a page when it first opens it. A page provides its own Layers.

const GeneralSettings = Component.lazy("GeneralSettings", () =>
  import("./GeneralSettings.ts").then((module) => module.GeneralSettings),
);
const AppearanceSettings = Component.lazy("AppearanceSettings", () =>
  import("./AppearanceSettings.ts").then((module) => module.AppearanceSettings),
);
const ChatSettings = Component.lazy("ChatSettings", () =>
  import("./ChatSettings.ts").then((module) => module.ChatSettings),
);
const DiffsSettings = Component.lazy("DiffsSettings", () =>
  import("./DiffsSettings.ts").then((module) => module.DiffsSettings),
);
const VoiceSettings = Component.lazy("VoiceSettings", () =>
  import("./VoiceSettings.ts").then((module) => module.VoiceSettings),
);
const LabsSettings = Component.lazy("LabsSettings", () =>
  import("./LabsSettings.ts").then((module) => module.LabsSettings),
);
const AboutSettings = Component.lazy("AboutSettings", () =>
  import("./AboutSettings.ts").then((module) => module.AboutSettings),
);
const KeybindingsSettings = Component.lazy("KeybindingsSettings", () =>
  import("./KeybindingsSettings.ts").then((module) => module.KeybindingsSettings),
);
const OpenSourceLicensesSettings = Component.lazy("OpenSourceLicensesSettings", () =>
  import("./OpenSourceLicensesSettings.ts").then((module) => module.OpenSourceLicensesSettings),
);
const ConnectionsSettings = Component.lazy("ConnectionsSettings", () =>
  import("./ConnectionsSettings.ts").then((module) => module.ConnectionsSettings),
);
const AccessSettings = Component.lazy("AccessSettings", () =>
  import("./AccessSettings.ts").then((module) => module.AccessSettings),
);
const DevicesSettings = Component.lazy("DevicesSettings", () =>
  import("./DevicesSettings.ts").then((module) => module.DevicesSettings),
);
const ToolsSettings = Component.lazy("ToolsSettings", () =>
  import("./ToolsSettings.ts").then((module) => module.ToolsSettings),
);
const SecretsSettings = Component.lazy("SecretsSettings", () =>
  import("./SecretsSettings.ts").then((module) => module.SecretsSettings),
);
const SourceControlSettings = Component.lazy("SourceControlSettings", () =>
  import("./SourceControlSettings.ts").then((module) => module.SourceControlSettings),
);
const BrowserSettings = Component.lazy("BrowserSettings", () =>
  import("./BrowserSettings.ts").then((module) => module.BrowserSettings),
);
const SnapShotSettings = Component.lazy("SnapShotSettings", () =>
  import("./SnapShotSettings.ts").then((module) => module.SnapShotSettings),
);
const ThreadsSettings = Component.lazy("ThreadsSettings", () =>
  import("./ThreadsSettings.ts").then((module) => module.ThreadsSettings),
);
const WorktreesSettings = Component.lazy("WorktreesSettings", () =>
  import("./WorktreesSettings.ts").then((module) => module.WorktreesSettings),
);
const MaintenanceSettings = Component.lazy("MaintenanceSettings", () =>
  import("./MaintenanceSettings.ts").then((module) => module.MaintenanceSettings),
);
const ProvidersSettings = Component.lazy("ProvidersSettings", () =>
  import("./ProvidersSettings.ts").then((module) => module.ProvidersSettings),
);
const ProjectsSettings = Component.lazy("ProjectsSettings", () =>
  import("./ProjectsSettings.ts").then((module) => module.ProjectsSettings),
);
const ArchivedSettings = Component.lazy("ArchivedSettings", () =>
  import("./ArchivedSettings.ts").then((module) => module.ArchivedSettings),
);
const ScheduledTasksSettings = Component.lazy("ScheduledTasksSettings", () =>
  import("./ScheduledTasksSettings.ts").then((module) => module.ScheduledTasksSettings),
);
const DiagnosticsSettings = Component.lazy("DiagnosticsSettings", () =>
  import("./DiagnosticsSettings.ts").then((module) => module.DiagnosticsSettings),
);

/** The page a section id names, or null for an unknown id. */
export function renderSettingsSection<Msg>(
  h: Html.H<Msg>,
  id: string,
  options: {
    readonly props: SettingsSectionProps;
    /** The props of the core pages, which also follow the app's theme and notifications. */
    readonly formProps: CoreFormProps;
    readonly onCoreEvent: (event: CoreFormEvents) => Msg;
    /** A page that picks its own environment, as Diagnostics' scope notice rows do. */
    readonly onSelectEnvironment: (environmentId: EnvironmentId) => Msg;
    /** Projects' "Add project": the command palette's add-project flow. */
    readonly onAddProject: () => Msg;
    /** A row the page asks the dialog to bring into view, as a settings link's hash does. */
    readonly onScrollTo: (targetId: string) => Msg;
  },
) {
  const { props, formProps, onCoreEvent, onSelectEnvironment, onAddProject, onScrollTo } = options;
  const core = { props: formProps, onEmit: onCoreEvent };
  switch (id) {
    case "general":
      return GeneralSettings(h, core);
    case "appearance":
      return AppearanceSettings(h, core);
    case "chat":
      return ChatSettings(h, core);
    case "diffs":
      return DiffsSettings(h, core);
    case "voice":
      return VoiceSettings(h, core);
    case "labs":
      return LabsSettings(h, core);
    case "about":
      return AboutSettings(h, core);
    case "keybindings":
      return KeybindingsSettings(h, {
        props: {
          projectScoped:
            (props.projectScope ?? null) !== null || (props.checkoutScope ?? null) !== null,
        },
      });
    case "open-source-licenses":
      return OpenSourceLicensesSettings(h, { props });
    case "connections":
      return ConnectionsSettings(h, { props });
    case "access":
      return AccessSettings(h, { props, onEmit: ({ targetId }) => onScrollTo(targetId) });
    case "devices":
      return DevicesSettings(h, { props });
    case "secrets":
      return SecretsSettings(h, { props });
    case "tools":
      return ToolsSettings(h, { props });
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
      // A link to another instance opens it, as apps/web keys its panel by the target.
      return ProvidersSettings(h, { key: `providers:${props.instanceId ?? ""}`, props });
    case "projects":
      return ProjectsSettings(h, { props, onEmit: () => onAddProject() });
    case "archived":
      return ArchivedSettings(h, { props });
    case "scheduled-tasks":
      return ScheduledTasksSettings(h, { props });
    case "diagnostics":
      return DiagnosticsSettings(h, {
        props,
        onEmit: ({ environmentId }) => onSelectEnvironment(environmentId),
      });
    default:
      return null;
  }
}
