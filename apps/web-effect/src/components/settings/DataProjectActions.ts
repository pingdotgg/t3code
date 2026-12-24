import { textDirection } from "@t3tools/shared/textDirection";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { ClientServerSettingsPatch, ServerSettings } from "@t3tools/contracts/settings";
import { ProjectScriptIcon, type ProjectScript } from "@t3tools/contracts/project";
import { ScopedProjectRef } from "@t3tools/contracts/environment";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronDown, Plus, Settings as SettingsGlyph } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import {
  Button,
  Dialog,
  Input,
  Label,
  LucideIcon,
  Menu,
  PlainButton,
  Popover,
  Settings,
  Switch,
  Textarea,
} from "../../ui/index.ts";
import {
  currentPlatform,
  formatShortcutLabel,
  keybindingFromKeyPress,
} from "./CoreKeybindingsLogic.ts";
import {
  EMPTY_SCRIPT_DRAFT,
  saveScriptDraft,
  SCRIPT_ICON_LABELS,
  ScriptDraft,
  scriptDraftFor,
  ScriptIcon,
} from "./DataProjects.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";

// apps/web's ProjectActionsSettings, ProjectActionsList and ProjectScriptEditorDialog. Actions are
// project-scoped server settings (`projectSettingsOverrides[id].defaultProjectScripts`), written
// to every checkout of the project on the connected environment.

/** The checkouts on the connected environment; the first is the one the page shows. */
export const DataProjectActionsProps = Schema.Struct({
  members: Schema.Array(SettingsDataApi.DataProject),
  /** The Projects page's props, which name the scope its inheritance icon explains. */
  section: SettingsSectionProps,
  /** "All projects": edits the environment's `defaultProjectScripts`, which projects inherit. */
  allProjects: Schema.optional(Schema.Boolean),
});
type DataProjectActionsProps = typeof DataProjectActionsProps.Type;

const ScriptSettings = ServerSettings.mapFields(
  Struct.pick([
    "defaultProjectScripts",
    "projectScriptOverrides",
    "projectSettingsFolded",
    "projectSettingsOverrides",
  ]),
);
type ScriptSettings = typeof ScriptSettings.Type;

/** The two keys an action write touches: the environment's list, or projects' overrides. */
const ScriptsPatch = ClientServerSettingsPatch.mapFields(
  Struct.pick(["defaultProjectScripts", "projectSettingsOverrides"]),
);
type ScriptsPatch = typeof ScriptsPatch.Type;

const Overlay = Schema.Literals(["none", "import", "icon", "delete"]);

export const DataProjectActionsModel = Schema.Struct({
  settings: Schema.NullOr(ScriptSettings),
  draft: Schema.NullOr(ScriptDraft),
  /**
   * The edited action was deleted elsewhere. A new one with its name gets its id, so the draft
   * stays unsaveable rather than overwrite it, as apps/web.
   */
  draftRemoved: Schema.Boolean,
  overlay: Overlay,
  fileScripts: Schema.NullOr(SettingsDataApi.DataT3FileScripts),
  keybindings: Schema.Array(SettingsDataApi.DataKeybinding),
  saving: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type DataProjectActionsModel = typeof DataProjectActionsModel.Type;

const DraftText = Schema.Literals(["name", "command", "previewUrl"]);
const DraftFlag = Schema.Literals([
  "runOnWorktreeCreate",
  "waitForSetup",
  "runOnSettle",
  "stopOnSettle",
  "autoOpenPreview",
]);

export const DataProjectActionsMessage = UiSchema.TaggedEnum({
  ReceivedScriptSettings: { settings: ScriptSettings },
  SucceededReadFileScripts: { fileScripts: SettingsDataApi.DataT3FileScripts },
  FailedReadFileScripts: { message: Schema.String },
  ReceivedKeybindings: { keybindings: Schema.Array(SettingsDataApi.DataKeybinding) },
  RequestedOpenImportMenu: {},
  RequestedCloseImportMenu: {},
  RequestedOpenIconPicker: {},
  RequestedCloseIconPicker: {},
  PressedAddScript: {},
  PressedEditScript: { scriptId: Schema.String },
  PressedDeleteScript: {},
  RequestedCloseDeleteDialog: {},
  PressedConfirmDeleteScript: {},
  PressedCancelScript: {},
  UpdatedDraftText: { field: DraftText, value: Schema.String },
  ToggledDraftFlag: { field: DraftFlag },
  SelectedScriptIcon: { icon: ProjectScriptIcon },
  PressedShortcutKey: {
    key: Schema.String,
    code: Schema.String,
    meta: Schema.Boolean,
    ctrl: Schema.Boolean,
    alt: Schema.Boolean,
    shift: Schema.Boolean,
    altGraph: Schema.Boolean,
  },
  PressedSaveScript: {},
  PressedResetScripts: {},
  PickedImportScript: { value: Schema.String },
  SucceededSaveScripts: { settings: ScriptSettings },
  FailedSaveScripts: { message: Schema.String },
  SucceededSetScriptShortcut: {},
  FailedSetScriptShortcut: { message: Schema.String },
});
export type DataProjectActionsMessage = typeof DataProjectActionsMessage.Type;

const pickScriptSettings = (settings: ServerSettings): ScriptSettings => ({
  defaultProjectScripts: settings.defaultProjectScripts,
  projectScriptOverrides: settings.projectScriptOverrides,
  projectSettingsFolded: settings.projectSettingsFolded,
  projectSettingsOverrides: settings.projectSettingsOverrides,
});

class ReadProjectFileScripts extends Command.Service<ReadProjectFileScripts>()(
  "settingsData/ReadProjectFileScripts",
  {
    args: { cwd: Schema.String, project: ScopedProjectRef },
    success: DataProjectActionsMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ cwd, project }) =>
        api.projectFileScripts(cwd, project).pipe(
          Effect.match({
            onSuccess: (fileScripts) =>
              DataProjectActionsMessage.SucceededReadFileScripts({ fileScripts }),
            onFailure: (error) =>
              DataProjectActionsMessage.FailedReadFileScripts({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

/** apps/web's useProjectScriptSettings: one override write covering every checkout. */
class SaveProjectScripts extends Command.Service<SaveProjectScripts>()(
  "settingsData/SaveProjectScripts",
  {
    args: { patch: ScriptsPatch },
    success: DataProjectActionsMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ patch }) =>
        core.updateServerSettings(patch).pipe(
          Effect.match({
            onSuccess: (settings) =>
              DataProjectActionsMessage.SucceededSaveScripts({
                settings: pickScriptSettings(settings),
              }),
            onFailure: (error) =>
              DataProjectActionsMessage.FailedSaveScripts({
                message: SettingsCoreApi.coreErrorText(error),
              }),
          }),
        );
    }),
  );
}
class SetScriptShortcut extends Command.Service<SetScriptShortcut>()(
  "settingsData/SetScriptShortcut",
  {
    args: {
      scriptId: Schema.String,
      key: Schema.NullOr(Schema.String),
      previousKey: Schema.NullOr(Schema.String),
    },
    success: DataProjectActionsMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return (input) =>
        api.setScriptShortcut(input).pipe(
          Effect.match({
            onSuccess: () => DataProjectActionsMessage.SucceededSetScriptShortcut(),
            onFailure: (error) =>
              DataProjectActionsMessage.FailedSetScriptShortcut({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

const shortcutFor = (
  keybindings: ReadonlyArray<SettingsDataApi.DataKeybinding>,
  scriptId: string,
) => keybindings.findLast((rule) => rule.command === `script.${scriptId}.run`)?.key ?? null;

const shortcutLabel = (key: string) => {
  const shortcut = parseKeybindingShortcut(key);
  return shortcut === null ? key : formatShortcutLabel(shortcut, currentPlatform());
};

const isIcon = (value: string | null): value is ProjectScriptIcon =>
  value !== null && (ProjectScriptIcon.literals as ReadonlyArray<string>).includes(value);

const TAG =
  "shrink-0 rounded-sm border border-border/60 px-1.5 py-px text-2xs font-normal text-muted-foreground";

const OPTION_ROW =
  "flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035]";

const rawId = (member: SettingsDataApi.DataProject) => member.id;

const scriptsOf = (settings: ScriptSettings, member: SettingsDataApi.DataProject) =>
  resolveProjectScripts(settings, { id: rawId(member), scripts: member.scripts });

/** The shown checkout's actions, and whether the other checkouts' differ. */
function currentScripts(
  settings: ScriptSettings | null,
  props: DataProjectActionsProps,
): { readonly scripts: ReadonlyArray<ProjectScript>; readonly mixed: boolean } {
  if (settings !== null && props.allProjects === true) {
    return { scripts: settings.defaultProjectScripts, mixed: false };
  }
  const members = props.members;
  const first = members[0];
  if (settings === null || first === undefined) return { scripts: [], mixed: false };
  const scripts = scriptsOf(settings, first);
  const encoded = JSON.stringify(scripts);
  return {
    scripts,
    mixed: members.some((member) => JSON.stringify(scriptsOf(settings, member)) !== encoded),
  };
}

function scriptsPatch(
  settings: ScriptSettings,
  props: DataProjectActionsProps,
  scripts: ReadonlyArray<ProjectScript>,
): ScriptsPatch {
  if (props.allProjects === true) return { defaultProjectScripts: scripts };
  return {
    projectSettingsOverrides: Object.fromEntries(
      props.members.map((member) => [
        rawId(member),
        { ...settings.projectSettingsOverrides[rawId(member)], defaultProjectScripts: scripts },
      ]),
    ),
  };
}

/** Drops the checkouts' own action lists, so they inherit the environment's again. */
function resetScriptsPatch(
  settings: ScriptSettings,
  members: ReadonlyArray<SettingsDataApi.DataProject>,
): ScriptsPatch {
  return {
    projectSettingsOverrides: Object.fromEntries(
      members.map((member) => {
        const { defaultProjectScripts: _scripts, ...rest } =
          settings.projectSettingsOverrides[rawId(member)] ?? {};
        return [rawId(member), rest];
      }),
    ),
  };
}

const withPatch = (settings: ScriptSettings, patch: ScriptsPatch): ScriptSettings => {
  if (patch.defaultProjectScripts !== undefined) {
    return { ...settings, defaultProjectScripts: patch.defaultProjectScripts };
  }
  const overrides = { ...settings.projectSettingsOverrides };
  for (const [projectId, entry] of Record.toEntries(patch.projectSettingsOverrides ?? {})) {
    if (entry === null) delete overrides[projectId];
    else overrides[projectId] = entry;
  }
  return { ...settings, projectSettingsOverrides: overrides };
};

export const DataProjectActions = Html.component({
  name: "DataProjectActions",
  props: DataProjectActionsProps,
  model: DataProjectActionsModel,
  message: DataProjectActionsMessage,
  reads: { i18n: I18n },
})
  .make({
    init: ($) => {
      const first = $.props.members[0];
      const base = $.set({
        settings: null,
        draft: null,
        draftRemoved: false,
        overlay: "none",
        fileScripts: null,
        keybindings: [],
        saving: false,
        error: null,
      });
      return first === undefined || $.props.allProjects === true
        ? base
        : base.run(
            ReadProjectFileScripts.make({
              cwd: first.workspaceRoot,
              project: { environmentId: first.environmentId, projectId: first.id },
            }),
          );
    },
    update: {
      ReceivedScriptSettings: ($, { settings }) => {
        const editingId = $.model.draft?.editingId ?? null;
        return $.evolve({
          settings,
          draftRemoved:
            $.model.draftRemoved ||
            (editingId !== null &&
              !currentScripts(settings, $.props).scripts.some((script) => script.id === editingId)),
        });
      },
      SucceededReadFileScripts: ($, { fileScripts }) => $.evolve({ fileScripts }),
      FailedReadFileScripts: ($) => $.evolve({ fileScripts: { status: "missing", scripts: [] } }),
      ReceivedKeybindings: ($, { keybindings }) => $.evolve({ keybindings }),
      RequestedOpenImportMenu: ($) => $.evolve({ overlay: "import" }),
      RequestedCloseImportMenu: ($) => $.evolve({ overlay: "none" }),
      RequestedOpenIconPicker: ($) => $.evolve({ overlay: "icon" }),
      RequestedCloseIconPicker: ($) => $.evolve({ overlay: "none" }),
      PressedDeleteScript: ($) => $.evolve({ overlay: "delete" }),
      RequestedCloseDeleteDialog: ($) => $.evolve({ overlay: "none" }),
      PressedAddScript: ($) =>
        $.evolve({ draft: EMPTY_SCRIPT_DRAFT, draftRemoved: false, overlay: "none", error: null }),
      PressedEditScript: ($, { scriptId }) => {
        const script = currentScripts($.model.settings, $.props).scripts.find(
          (entry) => entry.id === scriptId,
        );
        return script
          ? $.evolve({
              draft: scriptDraftFor(script, shortcutFor($.model.keybindings, script.id) ?? ""),
              draftRemoved: false,
              overlay: "none",
              error: null,
            })
          : $.model;
      },
      PressedConfirmDeleteScript: ($) => {
        const scriptId = $.model.draft?.editingId;
        const settings = $.model.settings;
        if (!scriptId || settings === null || $.model.saving) return $.model;
        const { scripts } = currentScripts(settings, $.props);
        const patch = scriptsPatch(
          settings,
          $.props,
          scripts.filter((script) => script.id !== scriptId),
        );
        const previousKey = shortcutFor($.model.keybindings, scriptId);
        const step = $.set({
          ...$.model,
          settings: withPatch(settings, patch),
          draft: null,
          overlay: "none",
          saving: true,
        }).run(SaveProjectScripts.make({ patch }));
        return previousKey === null
          ? step
          : step.run(SetScriptShortcut.make({ scriptId, key: null, previousKey }));
      },
      PressedCancelScript: ($) => $.evolve({ draft: null, overlay: "none", error: null }),
      UpdatedDraftText: ($, { field, value }) =>
        $.evolve({ draft: (draft) => (draft ? { ...draft, [field]: value } : draft) }),
      ToggledDraftFlag: ($, { field }) =>
        $.evolve({ draft: (draft) => (draft ? { ...draft, [field]: !draft[field] } : draft) }),
      SelectedScriptIcon: ($, { icon }) =>
        $.evolve({ draft: (draft) => (draft ? { ...draft, icon } : draft), overlay: "none" }),
      PressedShortcutKey: ($, press) => {
        // apps/web's capture: Backspace clears, Tab moves on, a bare modifier waits.
        if (press.key === "Tab") return $.model;
        const shortcut =
          press.key === "Backspace" || press.key === "Delete"
            ? ""
            : keybindingFromKeyPress(press, currentPlatform(), { layoutCharacter: true });
        return shortcut === null
          ? $.model
          : $.evolve({ draft: (draft) => (draft ? { ...draft, shortcut } : draft) });
      },
      PressedSaveScript: ($) => {
        const draft = $.model.draft;
        const settings = $.model.settings;
        if (draft === null || settings === null || $.model.saving) return $.model;
        const m = messagesFor($.reads.i18n.locale);
        if (!draft.name.trim()) return $.evolve({ error: m(msg("Name is required.")) });
        if (!draft.command.trim()) return $.evolve({ error: m(msg("Command is required.")) });
        if ($.model.draftRemoved) return $.evolve({ error: m(msg("Script not found.")) });
        const saved = saveScriptDraft(currentScripts(settings, $.props).scripts, draft);
        if (saved === null) return $.model;
        const patch = scriptsPatch(settings, $.props, saved.scripts);
        const previousKey = shortcutFor($.model.keybindings, saved.id);
        const key = draft.shortcut.trim().toLowerCase() || null;
        const step = $.set({
          ...$.model,
          settings: withPatch(settings, patch),
          draft: null,
          saving: true,
          error: null,
        }).run(SaveProjectScripts.make({ patch }));
        return key === previousKey
          ? step
          : step.run(SetScriptShortcut.make({ scriptId: saved.id, key, previousKey }));
      },
      PressedResetScripts: ($) => {
        const settings = $.model.settings;
        if (settings === null || $.model.saving) return $.model;
        const patch = resetScriptsPatch(settings, $.props.members);
        return $.set({
          ...$.model,
          settings: withPatch(settings, patch),
          saving: true,
          error: null,
        }).run(SaveProjectScripts.make({ patch }));
      },
      PickedImportScript: ($, { value }) => {
        const fileScript = $.model.fileScripts?.scripts[Number(value)];
        const settings = $.model.settings;
        if (!fileScript || settings === null || $.model.saving) {
          return $.evolve({ overlay: "none" });
        }
        const saved = saveScriptDraft(currentScripts(settings, $.props).scripts, {
          ...EMPTY_SCRIPT_DRAFT,
          name: fileScript.name,
          command: fileScript.command,
          icon: isIcon(fileScript.icon) ? fileScript.icon : "play",
          runOnWorktreeCreate: fileScript.runOnWorktreeCreate,
          waitForSetup: fileScript.runOnWorktreeCreate && !fileScript.async,
          runOnSettle: fileScript.runOnSettle,
          stopOnSettle: fileScript.stopOnSettle,
          previewUrl: fileScript.previewUrl ?? "",
          autoOpenPreview: fileScript.autoOpenPreview,
        });
        if (saved === null) return $.evolve({ overlay: "none" });
        const patch = scriptsPatch(settings, $.props, saved.scripts);
        return $.set({
          ...$.model,
          settings: withPatch(settings, patch),
          overlay: "none",
          saving: true,
        }).run(SaveProjectScripts.make({ patch }));
      },
      SucceededSaveScripts: ($, { settings }) => $.evolve({ settings, saving: false }),
      FailedSaveScripts: ($, { message }) =>
        $.evolve({ saving: false, error: messagesFor($.reads.i18n.locale)(message) }),
      SucceededSetScriptShortcut: ($) => $.model,
      FailedSetScriptShortcut: ($, { message }) =>
        $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
    },
    subscriptions: () => [
      Subscription.make(
        "project-action-settings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.serverState.pipe(
              Stream.map((state) =>
                DataProjectActionsMessage.ReceivedScriptSettings({
                  settings: pickScriptSettings(state.settings),
                }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
      Subscription.make(
        "project-action-keybindings",
        Stream.unwrap(
          Effect.map(SettingsDataApi.SettingsDataApi, (api) =>
            api.keybindings.pipe(
              Stream.map((keybindings) =>
                DataProjectActionsMessage.ReceivedKeybindings({ keybindings }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { scripts, mixed } = currentScripts(model.settings, h.props);
      const draft = model.draft;
      const disabled = model.saving || model.settings === null;
      const importable = (model.fileScripts?.scripts ?? [])
        .map((script, index) => ({ script, value: String(index) }))
        .filter(
          ({ script }) =>
            !scripts.some(
              (existing) =>
                existing.command === script.command ||
                existing.name.toLowerCase() === script.name.toLowerCase(),
            ),
        );
      const importMenu =
        importable.length === 0
          ? null
          : Menu.Root(h, {
              key: "import-scripts",
              props: {
                open: model.overlay === "import",
                items: importable.map(({ script, value }) => ({ value, label: script.name })),
                side: "bottom",
                align: "end",
              },
              onEmit: Menu.events(h, {
                onOpen: () => DataProjectActionsMessage.RequestedOpenImportMenu(),
                onClose: () => DataProjectActionsMessage.RequestedCloseImportMenu(),
                onPick: (value) => DataProjectActionsMessage.PickedImportScript({ value }),
              }),
              view: (menu) =>
                h.div.class("contents").children(
                  Button(h, {
                    variant: "ghost",
                    size: "xs",
                    disabled,
                    element: menu.trigger({ element: h.button }),
                  })
                    .attr("id", "import-scripts")
                    .children(m(msg("Import scripts")), LucideIcon(h, ChevronDown, { size: 14 })),
                  Menu.Popup(h, menu).children(
                    h.div
                      .class("px-2 py-1.5 text-xs font-medium text-muted-foreground")
                      .children(m(msg("Import from t3.json"))),
                    h.p
                      .class("px-2 pb-2 text-pretty text-sm text-muted-foreground")
                      .children(
                        m(msg("Add actions declared by this checkout without editing them first.")),
                      ),
                    h.div.class("mx-2 my-1 h-px bg-border forced-colors:bg-[GrayText]"),
                    importable.map(({ script, value }) =>
                      Menu.Item(h, menu, { value })
                        .key(value)
                        .children(
                          ScriptIcon(h, isIcon(script.icon) ? script.icon : "play", 16),
                          h.div
                            .class("min-w-0 flex-1")
                            .children(
                              h.div
                                .class("w-fit max-w-full truncate font-medium")
                                .attr("dir", textDirection(script.name))
                                .children(script.name),
                              h.div
                                .class("truncate font-mono text-muted-foreground")
                                .children(script.command),
                            ),
                        ),
                    ),
                  ),
                ),
            });

      const list =
        scripts.length === 0
          ? [
              h.p
                .class("px-3 py-2 text-base text-muted-foreground sm:px-4 sm:text-sm")
                .children(m(msg("No actions configured."))),
            ]
          : scripts.map((script) => {
              const shortcut = shortcutFor(model.keybindings, script.id);
              return h.div
                .key(script.id)
                .class("group [&>[data-slot=settings-row]]:py-2")
                .children(
                  Settings.Row(h, {
                    title: h.span.class("flex min-w-0 items-center gap-2").children(
                      h.span
                        .class("shrink-0 text-muted-foreground")
                        .children(ScriptIcon(h, script.icon, 16)),
                      h.span
                        .class("min-w-0 truncate")
                        .attr("dir", textDirection(script.name))
                        .children(script.name),
                      script.runOnWorktreeCreate
                        ? h.span.class(TAG).children(
                            m(
                              msg({
                                context: "badge, action runs when a worktree is created",
                              })`setup`,
                            ),
                          )
                        : null,
                      script.runOnSettle ? h.span.class(TAG).children(m(msg("on settle"))) : null,
                      script.previewUrl
                        ? h.span
                            .class(TAG, "max-sm:hidden")
                            .children(m(msg("preview · desktop only")))
                        : null,
                    ),
                    description: h.code
                      .class("block max-w-full truncate font-mono")
                      .children(script.command),
                    control: [
                      shortcut
                        ? h.span
                            .class("text-xs text-muted-foreground")
                            .children(shortcutLabel(shortcut))
                        : null,
                      h.span
                        .class(
                          "flex shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100",
                        )
                        .children(
                          Button(h, {
                            variant: "ghost-muted",
                            size: "icon-xs",
                            disabled,
                            onPress: DataProjectActionsMessage.PressedEditScript({
                              scriptId: script.id,
                            }),
                          })
                            .attr("aria-label", m(msg`Edit ${{ name: script.name }}`))
                            .children(LucideIcon(h, SettingsGlyph, { size: 14 })),
                        ),
                    ],
                  }),
                );
            });

      const environmentScope = h.props.allProjects === true;
      return Settings.Section(h, {
        title: environmentScope ? m(msg("Default actions")) : m(msg("Actions")),
        id: "project-actions",
        description: environmentScope
          ? m(msg("Inherited by every project on this environment unless overridden."))
          : undefined,
        headerAction: importMenu,
        children: [
          ...(mixed
            ? [
                Settings.Row(h, {
                  title: m(msg("Different actions across checkouts")),
                  description: m(
                    msg(
                      "Narrow the selection above to one checkout to edit its list. Adding an action here adds it to every selected checkout.",
                    ),
                  ),
                }),
              ]
            : list),
          Settings.Row(h, {
            title: h.span
              .class("inline-flex items-center gap-2")
              .children(
                LucideIcon(h, Plus, { size: 14 }).attr("class", "size-3.5 text-muted-foreground"),
                m(msg("Add action")),
              ),
            badge: InheritanceBadge(
              h,
              m,
              h.props.section,
              model.settings,
              "defaultProjectScripts",
              "",
              mixed,
            ),
            reset:
              model.settings !== null &&
              h.props.members.some((member) =>
                Object.hasOwn(
                  model.settings?.projectSettingsOverrides[rawId(member)] ?? {},
                  "defaultProjectScripts",
                ),
              )
                ? Settings.ResetButton(h, {
                    label: m(msg`Reset ${{ title: m(msg("Actions")) }} to default`),
                    resolve: m,
                    onPress: DataProjectActionsMessage.PressedResetScripts(),
                  })
                : null,
            description: environmentScope
              ? m(msg("Runs in each project's checkout or worktree, with an optional shortcut."))
              : m(msg("Runs in this checkout or its worktree, with an optional shortcut.")),
            control: Button(h, {
              variant: "outline",
              size: "sm",
              disabled: disabled || (!environmentScope && h.props.members.length === 0),
              onPress: DataProjectActionsMessage.PressedAddScript(),
            }).children(
              LucideIcon(h, Plus, { size: 14 }),
              m(msg({ context: "verb, adds a project action" })`Add`),
            ),
          }),
          model.fileScripts?.status === "invalid"
            ? Settings.Row(h, {
                title: m(msg("t3.json is invalid")),
                description: m(
                  msg(
                    "A t3.json exists in this checkout but fails to parse, so every action and icon it declares is ignored. Check the JSON syntax and icon values.",
                  ),
                ),
                tone: "warning",
              })
            : null,
          draft === null ? null : ScriptEditorDialog(h, m, draft, model),
          draft !== null && draft.editingId !== null && model.overlay === "delete"
            ? DeleteScriptDialog(
                h,
                m,
                scripts.find((script) => script.id === draft.editingId)?.name ?? draft.name,
              )
            : null,
          draft === null && model.error
            ? h.p
                .attr("role", "alert")
                .class("px-3 py-2 text-xs text-warning-foreground sm:px-4")
                .children(model.error)
            : null,
        ],
      });
    },
  })
  .pipe(
    Component.provide(ReadProjectFileScripts.layer),
    Component.provide(SaveProjectScripts.layer),
    Component.provide(SetScriptShortcut.layer),
  );

type H = Html.H<DataProjectActionsMessage>;

const text = (field: typeof DraftText.Type) => (value: string) =>
  DataProjectActionsMessage.UpdatedDraftText({ field, value });

const optionRow = (
  h: H,
  label: string,
  field: typeof DraftFlag.Type,
  checked: boolean,
  disabled = false,
) =>
  h.label.class(OPTION_ROW, disabled ? "opacity-60" : "").children(
    h.span.children(label),
    Switch(h, {
      checked,
      label,
      disabled,
      onToggle: DataProjectActionsMessage.ToggledDraftFlag({ field }),
    }),
  );

/** apps/web's ProjectScriptEditorDialog. */
function ScriptEditorDialog(h: H, m: M, draft: ScriptDraft, model: DataProjectActionsModel) {
  const isEditing = draft.editingId !== null;
  const iconPicker = Popover.Root(h, {
    key: "script-icon",
    props: { open: model.overlay === "icon", side: "bottom", align: "start" },
    onEmit: Popover.events(h, {
      onOpen: () => DataProjectActionsMessage.RequestedOpenIconPicker(),
      onClose: () => DataProjectActionsMessage.RequestedCloseIconPicker(),
    }),
    view: (popover) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "outline",
          size: "icon-picker",
          element: popover.trigger({ element: h.button }),
        })
          .attr("aria-label", m(msg("Choose icon")))
          .children(ScriptIcon(h, draft.icon, 18)),
        Popover.Content(h, popover, {
          children: [
            h.div.class("grid grid-cols-3 gap-2").children(
              ProjectScriptIcon.literals.map((icon) =>
                PlainButton(h, { onPress: DataProjectActionsMessage.SelectedScriptIcon({ icon }) })
                  .key(icon)
                  .attr("aria-pressed", icon === draft.icon ? "true" : "false")
                  .class(
                    "relative flex flex-col items-center gap-2 rounded-md border px-2 py-2 text-xs dark:border-transparent",
                    icon === draft.icon
                      ? "border-primary/70 bg-primary/10 ring-inset dark:ring-1 dark:ring-primary/30"
                      : "border-border/70 hover:bg-accent/60 dark:bg-white/[0.035]",
                  )
                  .children(ScriptIcon(h, icon, 16), h.span.children(m(SCRIPT_ICON_LABELS[icon]))),
              ),
            ),
          ],
        }),
      ),
  });
  return Dialog.Root(h, {
    key: "script-editor",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => DataProjectActionsMessage.PressedCancelScript() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              isEditing ? m(msg("Edit Action")) : m(msg("Add Action")),
            ),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Actions are project-scoped commands you can run from the top bar or keybindings.",
                ),
              ),
            ),
          ),
          Dialog.Panel(h).children(
            h.div.class("space-y-4").children(
              h.div.class("space-y-1.5").children(
                Label(h)
                  .attr("for", "script-name")
                  .children(m(msg("Name"))),
                h.div.class("flex items-center gap-2").children(
                  iconPicker,
                  Input(h, { value: draft.name, onUpdate: text("name") })
                    .attr("id", "script-name")
                    .attr("dir", "auto")
                    .attr("autofocus", "")
                    .attr("placeholder", m(msg({ context: "example action name" })`Test`)),
                ),
              ),
              h.div.class("space-y-1.5").children(
                Label(h)
                  .attr("for", "script-keybinding")
                  .children(m(msg("Keybinding"))),
                Input(h, { value: draft.shortcut })
                  .attr("id", "script-keybinding")
                  .attr("data-keybinding-capture", "")
                  .attr("readonly", "")
                  .attr("placeholder", m(msg("Press shortcut")))
                  .on(
                    "keydown",
                    // A bare Escape stays unhandled so it keeps dismissing the dialog.
                    (press) =>
                      press.key === "Tab" ||
                      (press.key === "Escape" &&
                        !press.meta &&
                        !press.ctrl &&
                        !press.alt &&
                        !press.shift)
                        ? undefined
                        : DataProjectActionsMessage.PressedShortcutKey({
                            key: press.key,
                            code: press.code,
                            meta: press.meta,
                            ctrl: press.ctrl,
                            alt: press.alt,
                            shift: press.shift,
                            altGraph: press.altGraph,
                          }),
                    { preventDefault: true },
                  ),
                h.p
                  .class("text-xs text-muted-foreground")
                  .children(
                    m(
                      msg(
                        "Press a shortcut. Use Backspace to clear. Shortcuts are environment-wide. Projects using the same action share its shortcut.",
                      ),
                    ),
                  ),
              ),
              h.div.class("space-y-1.5").children(
                Label(h)
                  .attr("for", "script-command")
                  .children(m(msg("Command"))),
                Textarea(h)
                  .attr("id", "script-command")
                  // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
                  .attr("placeholder", "bun test")
                  .value(draft.command)
                  .on("input", ({ value }) => text("command")(value)),
              ),
              h.div.class("space-y-1.5").children(
                Label(h)
                  .attr("for", "script-preview-url")
                  .children(m(msg("Preview URL (optional)"))),
                Input(h, { value: draft.previewUrl, onUpdate: text("previewUrl") })
                  .attr("id", "script-preview-url")
                  .attr("placeholder", "http://localhost:5173"),
                h.p
                  .class("text-xs text-muted-foreground")
                  .children(m(msg("Open this URL in the in-app preview when this action runs."))),
              ),
              optionRow(
                h,
                m(msg("Run automatically on worktree creation")),
                "runOnWorktreeCreate",
                draft.runOnWorktreeCreate,
              ),
              optionRow(
                h,
                m(msg("Wait for it to finish before the agent starts")),
                "waitForSetup",
                draft.waitForSetup,
                !draft.runOnWorktreeCreate,
              ),
              optionRow(
                h,
                m(msg("Run in the thread's worktree when the thread settles")),
                "runOnSettle",
                draft.runOnSettle,
              ),
              optionRow(
                h,
                m(msg("Stop this action when the thread settles")),
                "stopOnSettle",
                draft.stopOnSettle,
              ),
              optionRow(
                h,
                m(msg("Open preview automatically when this action runs")),
                "autoOpenPreview",
                draft.autoOpenPreview,
                draft.previewUrl.trim().length === 0,
              ),
              model.error
                ? h.p.attr("role", "alert").class("text-sm text-destructive").children(model.error)
                : null,
            ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            isEditing
              ? Button(h, {
                  variant: "destructive-outline",
                  onPress: DataProjectActionsMessage.PressedDeleteScript(),
                })
                  .class("mr-auto")
                  .children(m(msg({ context: "verb, delete the action" })`Delete`))
              : null,
            Button(h, {
              variant: "outline",
              onPress: DataProjectActionsMessage.PressedCancelScript(),
            }).children(m(msg("Cancel"))),
            Button(h, { onPress: DataProjectActionsMessage.PressedSaveScript() }).children(
              isEditing ? m(msg("Save changes")) : m(msg("Save action")),
            ),
          ),
        ],
      }),
  });
}

function DeleteScriptDialog(h: H, m: M, name: string) {
  return Dialog.AlertRoot(h, {
    key: "delete-script",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => DataProjectActionsMessage.RequestedCloseDeleteDialog(),
    }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg`Delete action "${{ name }}"?`)),
            Dialog.Description(h, dialog).children(m(msg("This action cannot be undone."))),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              onPress: DataProjectActionsMessage.RequestedCloseDeleteDialog(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              variant: "destructive",
              onPress: DataProjectActionsMessage.PressedConfirmDeleteScript(),
            }).children(m(msg("Delete action"))),
          ),
        ],
      }),
  });
}
