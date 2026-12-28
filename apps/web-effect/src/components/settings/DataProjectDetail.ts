import type * as Html from "effect/ui/html/Html";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import { Info, Trash2 } from "lucide";

import {
  Alert,
  AlertDescription,
  AlertLayout,
  Button,
  Input,
  LucideIcon,
  Settings,
  Switch,
} from "../../ui/index.ts";
import { DataModelPicker } from "./DataModelPicker.ts";
import { DataProjectActions } from "./DataProjectActions.ts";
import { projectFavicon } from "./DataProjectFavicon.ts";
import {
  PROJECT_GROUPING_MODE_LABELS,
  type DataProjectGroup,
  type DataProjectMember,
} from "./DataProjectGroups.ts";
import { DataProjectFilePicker } from "./DataProjectFilePicker.ts";
import { DataProjectRepositories } from "./DataProjectRepositories.ts";
import { DataProjectIconPicker } from "./DataProjectIconPicker.ts";
import { projectIconDescription } from "./DataProjects.ts";
import {
  effectiveModel,
  primaryEnvironmentOf,
  projectSettings,
  ProjectsSettingsMessage,
  traitValues,
  type ProjectsSettingsModel,
} from "./DataProjectsState.ts";
import { DataProjectWorktreeLayout } from "./DataProjectWorktreeLayout.ts";
import { projectScopeMembers } from "./DataProjectScope.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import type { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { isElectron } from "../../lib/desktop.ts";
import { isWindowsPlatform } from "@t3tools/client-runtime/state/projects";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";

// apps/web's ProjectSettingsPanel: the chosen group's settings, written to every checkout in it.

type H = Html.H<ProjectsSettingsMessage>;

export function ProjectDetail(
  h: H,
  m: M,
  model: ProjectsSettingsModel,
  group: DataProjectGroup,
  props: SettingsSectionProps,
) {
  const representative = group.representative;
  const members = group.members;
  const hasMultipleCheckouts = members.length > 1;
  const modelSelection = effectiveModel(model, props);
  const scoped = projectSettings(model, props);
  const workspace = scoped?.defaultThreadEnvMode ?? "local";
  const overrides = projectScopeMembers(props).map(
    (projectId) => model.settings?.projectSettingsOverrides[projectId],
  );
  const layers = (key: "defaultModelSelection" | "defaultThreadEnvMode") =>
    InheritanceBadge(h, m, props, model.settings, key);
  const favicon = (size: number) =>
    projectFavicon(
      h,
      { id: representative.id, title: group.displayName, projectIcon: representative.projectIcon },
      model.favicons,
      size,
    );

  const overview = Settings.Section(h, {
    title: m(msg("Project")),
    id: "project-overview",
    hideTitle: true,
    children: [
      Settings.Row(h, {
        title: m(msg("Name")),
        description: m(
          msg("The shared name for this project group in the sidebar and thread lists."),
        ),
        control: Input(h, {
          value: model.nameDraft ?? group.displayName,
          onUpdate: (value) => ProjectsSettingsMessage.UpdatedNameDraft({ value }),
          size: "sm",
          width: "w-full sm:w-64",
        })
          .attr("type", "text")
          .attr("aria-label", m(msg("Project name")))
          .attr("dir", "auto")
          .on("change", ({ value }) => ProjectsSettingsMessage.CommittedName({ value }))
          .on("keydown", ({ key, composing }) =>
            !composing && key === "Escape" && model.nameDraft !== null
              ? ProjectsSettingsMessage.CancelledNameDraft()
              : undefined,
          ),
      }),
      Settings.Row(h, {
        title: m(msg("Project icon")),
        description: projectIconDescription(representative, m),
        reset: members.some((member) => member.projectIcon !== null || member.faviconPath !== null)
          ? Settings.ResetButton(h, {
              label: m(msg("Reset project icon to default")),
              resolve: m,
              onPress: ProjectsSettingsMessage.PressedResetIcon(),
            })
          : null,
        control: h.div.class("flex items-center gap-2").children(
          favicon(24),
          Button(h, {
            variant: "outline",
            size: "sm",
            onPress: ProjectsSettingsMessage.PressedChooseIcon(),
          })
            .attr("aria-label", m(msg("Choose a project icon")))
            .children(m(msg("Choose icon"))),
          Button(h, {
            variant: "outline",
            size: "sm",
            onPress: ProjectsSettingsMessage.PressedChooseFile(),
          })
            .attr("aria-label", m(msg("Choose a project icon file")))
            .children(m(msg("Choose file"))),
        ),
      }),
      Settings.Row(h, {
        title: m(msg("Pin")),
        description: m(msg("Pinned projects come first in project pickers.")),
        control: Switch(h, {
          checked: group.pinned,
          label: m(msg("Pin project")),
          onToggle: ProjectsSettingsMessage.ToggledPinned(),
        }),
      }),
      Settings.Row(h, {
        title: m(msg({ context: "verb, archives a project" })`Archive`),
        description: group.archived
          ? m(msg("Hidden from project pickers. Threads and files are kept."))
          : m(msg("Hides the project from project pickers. Threads and files are kept.")),
        control: Button(h, {
          variant: "outline",
          size: "sm",
          onPress: ProjectsSettingsMessage.PressedArchiveProject(),
        }).children(
          group.archived
            ? m(msg("Unarchive"))
            : m(msg({ context: "verb, archives a project" })`Archive`),
        ),
      }),
    ],
  });

  const defaults = Settings.Section(h, {
    title: m(msg("New threads")),
    id: "project-defaults",
    children: [
      Settings.Row(h, {
        id: "default-model",
        title: m(msg("Model")),
        description: m(msg("Model for new threads in this project.")),
        badge: layers("defaultModelSelection"),
        reset: overrides.some((entry) => entry?.defaultModelSelection != null)
          ? Settings.ResetButton(h, {
              label: m(msg`Reset ${{ title: m(msg("Model")) }} to default`),
              resolve: m,
              onPress: ProjectsSettingsMessage.PressedResetModel(),
            })
          : null,
        control:
          modelSelection === null || model.models.length === 0
            ? h.span
                .class("text-sm text-muted-foreground")
                .children(m(msg("No providers available")))
            : DataModelPicker(h, {
                key: "project-model",
                props: {
                  label: m(msg("Project model")),
                  value: { instanceId: modelSelection.instanceId, model: modelSelection.model },
                  models: model.models,
                  optionValues: traitValues(modelSelection),
                  showOptions: true,
                  offerSetup: "agents",
                  optionsLabel: m(
                    msg`${{ model: m(msg("Project model")) }} ${{ option: m(msg({ context: "heading for model options" })`Options`) }}`,
                  ),
                },
                onEmit: {
                  PickedModel: ({ instanceId, model: picked }) =>
                    ProjectsSettingsMessage.PickedProjectModel({ instanceId, model: picked }),
                  ChangedOptions: ({ options }) =>
                    ProjectsSettingsMessage.ChangedProjectModelOptions({ options }),
                },
              }),
      }),
      Settings.Row(h, {
        id: "new-threads",
        title: m(msg("Workspace")),
        badge: layers("defaultThreadEnvMode"),
        description: m(msg("Where new threads in this project start.")),
        reset: overrides.some((entry) => entry?.defaultThreadEnvMode != null)
          ? Settings.ResetButton(h, {
              label: m(msg`Reset ${{ title: m(msg("Workspace")) }} to default`),
              resolve: m,
              onPress: ProjectsSettingsMessage.PressedResetWorkspace(),
            })
          : null,
        control: SettingsSelect(h, {
          key: "project-workspace",
          label: m(msg("Default workspace")),
          value: workspace,
          options: [
            { value: "local", label: m(msg("Current checkout")) },
            { value: "worktree", label: m(msg("New worktree")) },
          ],
          onChange: (mode) => ProjectsSettingsMessage.SelectedWorkspace({ mode }),
        }),
      }),
    ],
  });

  // Actions and folders are the connected environment's to write.
  const isLocal = (member: DataProjectMember) =>
    member.environmentId === (props.environmentId ?? primaryEnvironmentOf(props));
  const repositories = DataProjectRepositories(h, {
    key: `repositories-${group.projectKey}`,
    props: {
      members: members.map((member) => ({
        id: member.id,
        environmentId: member.environmentId,
        environmentLabel: member.environmentLabel,
        workspaceRoot: member.workspaceRoot,
        physicalProjectKey: member.physicalProjectKey,
        trackedFolders: member.trackedFolders,
        editable: isLocal(member),
      })),
    },
    onEmit: {
      ChangedFolders: () => ProjectsSettingsMessage.SucceededProjectChange(),
      FailedChange: ({ message }) => ProjectsSettingsMessage.FailedProjectChange({ message }),
    },
  });

  const groupingSelect = (member: DataProjectMember) => {
    const selection = model.grouping.overrides[member.physicalProjectKey] ?? "inherit";
    const labels = PROJECT_GROUPING_MODE_LABELS;
    return SettingsSelect(h, {
      key: `grouping-${member.physicalProjectKey}`,
      label: m(
        msg`Grouping rule for ${{ path: member.workspaceRoot }} on ${{
          environment: member.environmentLabel
            ? `${member.environmentLabel} (${member.environmentId})`
            : member.environmentId,
        }}`,
      ),
      value: selection,
      width: "w-full",
      options: [
        {
          value: "inherit",
          label: m(msg`Default (${{ mode: m(labels[model.grouping.mode]) }})`),
          menuLabel: m(msg("Use global default")),
        },
        { value: "repository", label: m(labels.repository) },
        { value: "repository_path", label: m(labels.repository_path) },
        { value: "separate", label: m(labels.separate) },
      ],
      onChange: (value) =>
        ProjectsSettingsMessage.SelectedGroupingRule({
          overrideKey: member.physicalProjectKey,
          selection: value,
        }),
    });
  };
  const checkoutControls = (member: DataProjectMember) =>
    h.div.class("flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-auto").children(
      h.div
        .class("min-w-0 flex-1 @min-[32rem]/settings-row:w-72 @min-[32rem]/settings-row:flex-none")
        .children(groupingSelect(member)),
      hasMultipleCheckouts
        ? Button(h, {
            variant: "outline",
            size: "sm",
            onPress: ProjectsSettingsMessage.PressedRemoveMembers({
              memberIds: [member.id],
              groupKey: null,
            }),
          })
            .attr("aria-label", m(msg`Remove checkout ${{ path: member.workspaceRoot }}`))
            .children(m(msg({ context: "verb, removes a checkout" })`Remove`))
        : null,
    );
  const environments = Array.from(new Set(members.map((member) => member.environmentId)));
  const checkouts = Settings.Section(h, {
    title: m(msg("Checkouts")),
    children: [
      h.p
        .class("px-3 py-2.5 text-xs text-muted-foreground sm:px-4")
        .children(
          m(
            msg(
              "Grouping rule decides how each checkout joins project groups in the sidebar. Changing it can move a checkout to a different project.",
            ),
          ),
        ),
      ...(environments.length === 1
        ? members.map((member) =>
            Settings.Row(h, {
              title: member.environmentLabel ?? m(msg("Environment")),
              description: member.workspaceRoot,
              control: checkoutControls(member),
            }).key(member.physicalProjectKey),
          )
        : environments.map((environmentId) => {
            const onMachine = members.filter((member) => member.environmentId === environmentId);
            const first = onMachine[0]!;
            const hasMultiple = onMachine.length > 1;
            return Settings.Row(h, {
              title: first.environmentLabel ?? m(msg("Environment")),
              description: h.span.children(
                h.span.class("block truncate").children(environmentId),
                hasMultiple
                  ? null
                  : h.span
                      .class("block truncate")
                      .attr("title", first.workspaceRoot)
                      .children(first.workspaceRoot),
              ),
              control: hasMultiple ? undefined : checkoutControls(first),
              children: hasMultiple
                ? [
                    h.div.class("space-y-3 pb-2 pt-1").children(
                      onMachine.map((member) =>
                        h.div
                          .key(member.physicalProjectKey)
                          .class(
                            "flex min-w-0 flex-col gap-1.5 @min-[36rem]/settings-row:flex-row @min-[36rem]/settings-row:items-center @min-[36rem]/settings-row:justify-between @min-[36rem]/settings-row:gap-3",
                          )
                          .children(
                            h.span
                              .class("min-w-0 max-w-full truncate text-xs text-muted-foreground/80")
                              .attr("title", member.workspaceRoot)
                              .children(member.workspaceRoot),
                            h.div.class("shrink-0").children(checkoutControls(member)),
                          ),
                      ),
                    ),
                  ]
                : [],
            }).key(environmentId);
          })),
    ],
  });

  const danger = Settings.Section(h, {
    title: m(msg("Danger")),
    children: [
      Settings.Row(h, {
        title: hasMultipleCheckouts
          ? m(msg("Remove this project everywhere"))
          : m(msg("Remove project")),
        description: hasMultipleCheckouts
          ? m(
              msg`${plural({ count: members.length }, { other: part`Deletes all ${{ count: members.length }} checkout entries and their threads on every machine. Files on disk are not touched.` })}`,
            )
          : m(msg("Deletes the project entry and its threads. Files on disk are not touched.")),
        control: Button(h, {
          variant: "destructive-outline",
          size: "sm",
          disabled: model.busy,
          onPress: ProjectsSettingsMessage.PressedRemoveMembers({
            memberIds: members.map((member) => member.id),
            groupKey: null,
          }),
        }).children(
          LucideIcon(h, Trash2, { size: 16 }),
          hasMultipleCheckouts ? m(msg("Remove all entries")) : m(msg("Remove project")),
        ),
      }),
    ],
  });

  const localMembers = members.filter(isLocal);

  return [
    Alert(h, { variant: "info", size: "lg" }).children(
      AlertLayout(h, {
        icon: LucideIcon(h, Info, { size: 16 }),
        content: [
          AlertDescription(h)
            .class("text-muted-foreground opacity-100")
            .children(
              m(
                msg(
                  "Can't find a setting? Keep this project picked above and hop to any other settings page.",
                ),
              ),
            ),
        ],
      }),
    ),
    overview,
    defaults,
    DataProjectActions(h, {
      key: `actions-${group.projectKey}`,
      props: { members: localMembers, section: props },
    }),
    repositories,
    ...members.map((member) =>
      DataProjectWorktreeLayout(h, {
        key: `layout-${member.id}`,
        props: { project: { environmentId: member.environmentId, projectId: member.id } },
      }),
    ),
    checkouts,
    danger,
    model.dialog === "icon"
      ? DataProjectIconPicker(h, {
          key: `icon-${group.projectKey}`,
          props: { projectName: representative.title, current: representative.projectIcon },
          onEmit: {
            Picked: ({ icon }) => ProjectsSettingsMessage.PickedIcon({ icon }),
            Cancelled: () => ProjectsSettingsMessage.CancelledIconPicker(),
            Changed: () => undefined,
          },
        })
      : null,
    model.dialog === "file"
      ? DataProjectFilePicker(h, {
          key: `file-${group.projectKey}`,
          props: {
            cwd: representative.workspaceRoot,
            project: { environmentId: representative.environmentId, projectId: representative.id },
            projectName: group.displayName,
            // apps/web: every checkout is on this machine, and on Windows its root is a Windows path.
            canPickExternal:
              isElectron &&
              members.every(
                (member) =>
                  member.environmentId === primaryEnvironmentOf(props) &&
                  (!isWindowsPlatform(navigator.platform) ||
                    isWindowsAbsolutePath(member.workspaceRoot)),
              ),
          },
          onEmit: {
            Picked: ({ path }) => ProjectsSettingsMessage.PickedFaviconFile({ path }),
            Cancelled: () => ProjectsSettingsMessage.CancelledFilePicker(),
          },
        })
      : null,
  ];
}
