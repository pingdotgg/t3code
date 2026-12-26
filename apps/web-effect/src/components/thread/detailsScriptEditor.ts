import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProjectScript, ProjectScriptIcon } from "@t3tools/contracts/project";
import { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { ProjectScriptItem } from "../../model.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import {
  Button,
  Dialog,
  Input,
  Label,
  PlainButton,
  Popover,
  Switch,
  Textarea,
} from "../../ui/index.ts";
import { currentPlatform, keybindingFromKeyPress } from "../settings/CoreKeybindingsLogic.ts";
import {
  EMPTY_SCRIPT_DRAFT,
  saveScriptDraft,
  SCRIPT_ICON_LABELS,
  ScriptDraft,
  ScriptIcon,
} from "../settings/DataProjects.ts";

// apps/web ProjectScriptEditorDialog as the details card opens it to add a project script, saved to
// the project's settings override as apps/web's useProjectScriptEditing does.

export const ScriptSettings = ServerSettings.mapFields(
  Struct.pick([
    "defaultProjectScripts",
    "projectScriptOverrides",
    "projectSettingsFolded",
    "projectSettingsOverrides",
  ]),
);
type ScriptSettings = typeof ScriptSettings.Type;

export const DetailsScriptEditorProps = Schema.Struct({
  projectId: ProjectId,
  /** The project's own scripts, used when no settings override replaces them. */
  projectScripts: Schema.Array(ProjectScriptItem),
});
type Props = typeof DetailsScriptEditorProps.Type;

const DraftText = Schema.Literals(["name", "command", "previewUrl"]);
const DraftFlag = Schema.Literals([
  "runOnWorktreeCreate",
  "waitForSetup",
  "runOnSettle",
  "stopOnSettle",
  "autoOpenPreview",
]);

const DetailsScriptEditorMessage = UiSchema.TaggedEnum({
  ReceivedSettings: { settings: ScriptSettings },
  ReceivedKeybindings: { keybindings: Schema.Array(SettingsDataApi.DataKeybinding) },
  RequestedIconPicker: { open: Schema.Boolean },
  SelectedIcon: { icon: ProjectScriptIcon },
  UpdatedDraftText: { field: DraftText, value: Schema.String },
  ToggledDraftFlag: { field: DraftFlag },
  PressedShortcutKey: {
    key: Schema.String,
    code: Schema.String,
    meta: Schema.Boolean,
    ctrl: Schema.Boolean,
    alt: Schema.Boolean,
    shift: Schema.Boolean,
    altGraph: Schema.Boolean,
  },
  PressedSave: {},
  PressedCancel: {},
  SucceededSave: {},
  FailedSave: { message: Schema.String },
});
type DetailsScriptEditorMessage = typeof DetailsScriptEditorMessage.Type;
type H = Html.H<DetailsScriptEditorMessage>;

export const DetailsScriptEditorEvents = UiSchema.TaggedEnum({ Closed: {} });

const fallbackScript = (item: ProjectScriptItem): ProjectScript => ({
  id: item.id,
  name: item.name,
  command: item.command,
  icon: "play",
  runOnWorktreeCreate: false,
});

const scriptsOf = (settings: ScriptSettings, props: Props) =>
  resolveProjectScripts(settings, {
    id: props.projectId,
    scripts: props.projectScripts.map(fallbackScript),
  });

const shortcutFor = (
  keybindings: ReadonlyArray<SettingsDataApi.DataKeybinding>,
  scriptId: string,
) => keybindings.findLast((rule) => rule.command === `script.${scriptId}.run`)?.key ?? null;

class SaveScripts extends Command.Service<SaveScripts>()("t3/thread/details/SaveScripts", {
  args: {
    projectId: ProjectId,
    settings: ScriptSettings,
    scripts: Schema.Array(ProjectScript),
    scriptId: Schema.String,
    key: Schema.NullOr(Schema.String),
    previousKey: Schema.NullOr(Schema.String),
  },
  success: DetailsScriptEditorMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      const data = yield* SettingsDataApi.SettingsDataApi;
      return ({ projectId, settings, scripts, scriptId, key, previousKey }) => {
        const save = core.updateServerSettings({
          projectSettingsOverrides: {
            [projectId]: {
              ...settings.projectSettingsOverrides[projectId],
              defaultProjectScripts: scripts,
            },
          },
        });
        return save.pipe(
          Effect.mapError(SettingsCoreApi.coreErrorText),
          Effect.andThen(
            key === previousKey
              ? Effect.void
              : data
                  .setScriptShortcut({ scriptId, key, previousKey })
                  .pipe(Effect.mapError(SettingsDataApi.dataErrorText)),
          ),
          Effect.match({
            onSuccess: () => DetailsScriptEditorMessage.SucceededSave(),
            onFailure: (message) => DetailsScriptEditorMessage.FailedSave({ message }),
          }),
        );
      };
    }),
  );
}

export const DetailsScriptEditor = Html.component({
  name: "DetailsScriptEditor",
  props: DetailsScriptEditorProps,
  model: Schema.Struct({
    settings: Schema.NullOr(ScriptSettings),
    keybindings: Schema.Array(SettingsDataApi.DataKeybinding),
    draft: ScriptDraft,
    iconPickerOpen: Schema.Boolean,
    saving: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: DetailsScriptEditorMessage,
  events: DetailsScriptEditorEvents,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        settings: null,
        keybindings: [],
        draft: EMPTY_SCRIPT_DRAFT,
        iconPickerOpen: false,
        saving: false,
        error: null,
      }),
    update: {
      ReceivedSettings: ($, { settings }) => $.evolve({ settings }),
      ReceivedKeybindings: ($, { keybindings }) => $.evolve({ keybindings }),
      RequestedIconPicker: ($, { open }) => $.evolve({ iconPickerOpen: open }),
      SelectedIcon: ($, { icon }) =>
        $.evolve({ draft: (draft) => ({ ...draft, icon }), iconPickerOpen: false }),
      UpdatedDraftText: ($, { field, value }) =>
        $.evolve({ draft: (draft) => ({ ...draft, [field]: value }) }),
      ToggledDraftFlag: ($, { field }) =>
        $.evolve({ draft: (draft) => ({ ...draft, [field]: !draft[field] }) }),
      PressedShortcutKey: ($, press) => {
        if (press.key === "Tab") return $;
        const shortcut =
          press.key === "Backspace" || press.key === "Delete"
            ? ""
            : keybindingFromKeyPress(press, currentPlatform(), { layoutCharacter: true });
        return shortcut === null ? $ : $.evolve({ draft: (draft) => ({ ...draft, shortcut }) });
      },
      PressedSave: ($) => {
        const { draft, settings } = $.model;
        if (settings === null || $.model.saving) return $;
        const m = messagesFor($.reads.i18n.locale);
        if (!draft.name.trim()) return $.evolve({ error: m(msg("Name is required.")) });
        if (!draft.command.trim()) return $.evolve({ error: m(msg("Command is required.")) });
        const saved = saveScriptDraft(scriptsOf(settings, $.props), draft);
        if (saved === null) return $;
        return $.evolve({ saving: true, error: null }).run(
          SaveScripts.make({
            projectId: $.props.projectId,
            settings,
            scripts: saved.scripts,
            scriptId: saved.id,
            key: draft.shortcut.trim().toLowerCase() || null,
            previousKey: shortcutFor($.model.keybindings, saved.id),
          }),
        );
      },
      PressedCancel: ($) => $.emit(DetailsScriptEditorEvents.Closed()),
      SucceededSave: ($) => $.evolve({ saving: false }).emit(DetailsScriptEditorEvents.Closed()),
      FailedSave: ($, { message }) => $.evolve({ saving: false, error: message }),
    },
    subscriptions: () => [
      Subscription.make(
        "settings",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (core) =>
            core.serverState.pipe(
              Stream.map((state) =>
                DetailsScriptEditorMessage.ReceivedSettings({
                  settings: {
                    defaultProjectScripts: state.settings.defaultProjectScripts,
                    projectScriptOverrides: state.settings.projectScriptOverrides,
                    projectSettingsFolded: state.settings.projectSettingsFolded,
                    projectSettingsOverrides: state.settings.projectSettingsOverrides,
                  },
                }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
      Subscription.make(
        "keybindings",
        Stream.unwrap(
          Effect.map(SettingsDataApi.SettingsDataApi, (api) =>
            api.keybindings.pipe(
              Stream.map((keybindings) =>
                DetailsScriptEditorMessage.ReceivedKeybindings({ keybindings }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const draft = model.draft;
      return Dialog.Root(h, {
        key: "script-editor",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => DetailsScriptEditorMessage.PressedCancel() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            resolve: m,
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(m(msg("Add Action"))),
                Dialog.Description(h, dialog).children(
                  m(
                    msg(
                      "Actions are project-scoped commands you can run from the top bar or keybindings.",
                    ),
                  ),
                ),
              ),
              Dialog.Panel(h).children(form(h, m, draft, model.iconPickerOpen, model.error)),
              Dialog.Footer(h, { variant: "bare" }).children(
                Button(h, {
                  variant: "outline",
                  onPress: DetailsScriptEditorMessage.PressedCancel(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  disabled: model.saving || model.settings === null,
                  onPress: DetailsScriptEditorMessage.PressedSave(),
                }).children(m(msg("Save action"))),
              ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide(SaveScripts.layer));

const OPTION_ROW =
  "flex items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2 text-sm dark:border-transparent dark:bg-white/[0.035]";

const text = (field: typeof DraftText.Type) => (value: string) =>
  DetailsScriptEditorMessage.UpdatedDraftText({ field, value });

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
      onToggle: DetailsScriptEditorMessage.ToggledDraftFlag({ field }),
    }),
  );

function form(h: H, m: M, draft: ScriptDraft, iconPickerOpen: boolean, error: string | null) {
  const iconPicker = Popover.Root(h, {
    key: "script-icon",
    props: { open: iconPickerOpen, side: "bottom", align: "start" },
    onEmit: Popover.events(h, {
      onOpen: () => DetailsScriptEditorMessage.RequestedIconPicker({ open: true }),
      onClose: () => DetailsScriptEditorMessage.RequestedIconPicker({ open: false }),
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
                PlainButton(h, { onPress: DetailsScriptEditorMessage.SelectedIcon({ icon }) })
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
  return h.div.class("space-y-4").children(
    h.div.class("space-y-1.5").children(
      Label(h)
        .attr("for", "details-script-name")
        .children(m(msg("Name"))),
      h.div.class("flex items-center gap-2").children(
        iconPicker,
        Input(h, { value: draft.name, onUpdate: text("name") })
          .attr("id", "details-script-name")
          .attr("dir", "auto")
          .attr("autofocus", "")
          .attr("placeholder", m(msg({ context: "example action name" })`Test`)),
      ),
    ),
    h.div.class("space-y-1.5").children(
      Label(h)
        .attr("for", "details-script-keybinding")
        .children(m(msg("Keybinding"))),
      Input(h, { value: draft.shortcut })
        .attr("id", "details-script-keybinding")
        .attr("data-keybinding-capture", "")
        .attr("readonly", "")
        .attr("placeholder", m(msg("Press shortcut")))
        .on(
          "keydown",
          // A bare Escape stays unhandled so it keeps dismissing the dialog.
          (press) =>
            press.key === "Tab" ||
            (press.key === "Escape" && !press.meta && !press.ctrl && !press.alt && !press.shift)
              ? undefined
              : DetailsScriptEditorMessage.PressedShortcutKey({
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
        .attr("for", "details-script-command")
        .children(m(msg("Command"))),
      Textarea(h)
        .attr("id", "details-script-command")
        .attr("dir", "ltr")
        // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
        .attr("placeholder", "bun test")
        .value(draft.command)
        .on("input", ({ value }) => text("command")(value)),
    ),
    h.div.class("space-y-1.5").children(
      Label(h)
        .attr("for", "details-script-preview-url")
        .children(m(msg("Preview URL (optional)"))),
      Input(h, { value: draft.previewUrl, onUpdate: text("previewUrl") })
        .attr("id", "details-script-preview-url")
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
    error ? h.p.attr("role", "alert").class("text-sm text-destructive").children(error) : null,
  );
}
