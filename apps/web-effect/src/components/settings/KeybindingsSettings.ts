import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { Command, Component, Mount, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { EditorId, KeybindingCommand, type KeybindingWhenNode } from "@t3tools/contracts";
import { mergeWithDefaultKeybindings, parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { CircleX, Minus } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { isElectron } from "../../lib/desktop.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Icons } from "../Icons.ts";
import {
  buildKeybindingRows,
  commandLabel,
  currentPlatform,
  filterKeybindingRows,
  groupKeybindingRows,
  keybindingCommandOptions,
  keybindingCommandShortcuts,
  keybindingConflictLabels,
  keybindingFromKeyPress,
  rowKeybindingTarget,
  keybindingPillCaps,
  formatShortcutLabel,
  buildWhenExpressionGroup,
  defaultWhenCondition,
  defaultWhenGroup,
  flattenWhenChildren,
  isKnownWhenVariable,
  parseWhenDraft,
  unknownWhenVariables,
  whenAstToExpression,
  whenCondition,
  whenConditionParts,
  whenExpressionError,
  whenNodeRemoveLabel,
  whenVariableOptions,
  type KeybindingRow,
  type WhenOperator,
} from "./CoreKeybindingsLogic.ts";
import { CoreServerState } from "./CoreSettingsDomain.ts";
import { CoreIcon } from "./CoreSettingsIcons.ts";
import { keybindingSearchAnchorId } from "./CoreSettingsSearch.ts";
import { resolveCopy } from "./CoreSettingsForm.ts";
import { SettingsRow, CoreSelect } from "./CoreSettingsUi.ts";
import {
  Alert,
  Badge,
  Button,
  Empty,
  Kbd,
  KbdGroup,
  LucideIcon,
  Menu,
  Popover,
  Settings,
  Toggle,
  inputClass,
  Tooltip,
  SearchInput,
} from "../../ui/index.ts";

// Port of apps/web/src/components/settings/KeybindingsSettings.tsx: search, grouped rows, record a
// shortcut, edit its when clause, conflict warnings, reset, unassign, remove and add.

const KeybindingDraft = Schema.Struct({
  rowId: Schema.String,
  command: Schema.String,
  keyDraft: Schema.String,
  whenDraft: Schema.String,
  recording: Schema.Boolean,
  editingWhen: Schema.Boolean,
});
type KeybindingDraft = typeof KeybindingDraft.Type;

const NEW_ROW_ID = "\u0000new";

const KeybindingsSettingsModel = Schema.Struct({
  server: Schema.NullOr(CoreServerState),
  serverError: Schema.NullOr(Schema.String),
  query: Schema.String,
  draft: Schema.NullOr(KeybindingDraft),
  menuRowId: Schema.NullOr(Schema.String),
  commandMenuOpen: Schema.Boolean,
  commandQuery: Schema.String,
  saving: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
type KeybindingsSettingsModel = typeof KeybindingsSettingsModel.Type;

const KeyPress = {
  key: Schema.String,
  meta: Schema.Boolean,
  ctrl: Schema.Boolean,
  alt: Schema.Boolean,
  shift: Schema.Boolean,
};

const KeybindingsSettingsMessage = UiSchema.TaggedEnum({
  ReceivedServerState: { state: CoreServerState },
  FailedServerState: { message: Schema.String },
  UpdatedQuery: { value: Schema.String },
  PressedEditShortcut: { rowId: Schema.String },
  PressedEditWhen: { rowId: Schema.String },
  ClosedWhenEditor: {},
  PressedKeyInRecorder: KeyPress,
  UpdatedKeyDraft: { value: Schema.String },
  FocusedRecorder: {},
  BlurredRecorder: {},
  UpdatedWhenDraft: { value: Schema.String },
  PressedCancelEdit: {},
  PressedSave: {},
  OpenedRowMenu: { rowId: Schema.String },
  ClosedRowMenu: {},
  PressedReset: { rowId: Schema.String },
  PressedUnassign: { rowId: Schema.String },
  PressedRemove: { rowId: Schema.String },
  PressedAdd: {},
  RequestedOpenCommandMenu: {},
  RequestedCloseCommandMenu: {},
  UpdatedCommandQuery: { query: Schema.String },
  PickedNewCommand: { command: Schema.String },
  SucceededSaveKeybinding: {},
  FailedSaveKeybinding: { message: Schema.String },
  PressedOpenFile: {},
  FailedOpenFile: { message: Schema.String },
});
type KeybindingsSettingsMessage = typeof KeybindingsSettingsMessage.Type;

const KeybindingTarget = Schema.Struct({
  key: Schema.String,
  command: Schema.String,
  when: Schema.optional(Schema.String),
});

const RemoveKeybindingInput = Schema.Struct({
  key: Schema.String,
  command: KeybindingCommand,
  when: Schema.optional(Schema.String),
});
const SaveKeybindingInput = Schema.Struct({
  key: Schema.String,
  command: KeybindingCommand,
  when: Schema.optional(Schema.String),
  replace: Schema.optional(RemoveKeybindingInput),
});

const decodeSaveKeybindingInput = Schema.decodeUnknownEffect(SaveKeybindingInput);
const decodeRemoveKeybindingInput = Schema.decodeUnknownEffect(RemoveKeybindingInput);

class SaveKeybinding extends Command.Service<SaveKeybinding>()("t3/settingsCore/SaveKeybinding", {
  args: {
    key: Schema.String,
    command: Schema.String,
    when: Schema.optional(Schema.String),
    replace: Schema.optional(KeybindingTarget),
  },
  success: KeybindingsSettingsMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return (args) =>
        decodeSaveKeybindingInput(args).pipe(
          Effect.mapError(() => msg("The keybinding is not valid.")),
          Effect.flatMap((input) =>
            api.upsertKeybinding(input).pipe(Effect.mapError(SettingsCoreApi.coreErrorText)),
          ),
          Effect.match({
            onSuccess: () => KeybindingsSettingsMessage.SucceededSaveKeybinding(),
            onFailure: (message) => KeybindingsSettingsMessage.FailedSaveKeybinding({ message }),
          }),
        );
    }),
  );
}

class RemoveKeybinding extends Command.Service<RemoveKeybinding>()(
  "t3/settingsCore/RemoveKeybinding",
  { args: KeybindingTarget.fields, success: KeybindingsSettingsMessage, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return (args) =>
        decodeRemoveKeybindingInput(args).pipe(
          Effect.mapError(() => msg("The keybinding is not valid.")),
          Effect.flatMap((input) =>
            api.removeKeybinding(input).pipe(Effect.mapError(SettingsCoreApi.coreErrorText)),
          ),
          Effect.match({
            onSuccess: () => KeybindingsSettingsMessage.SucceededSaveKeybinding(),
            onFailure: (message) => KeybindingsSettingsMessage.FailedSaveKeybinding({ message }),
          }),
        );
    }),
  );
}

class OpenKeybindingsFile extends Command.Service<OpenKeybindingsFile>()(
  "t3/settingsCore/OpenKeybindingsFile",
  {
    args: { path: Schema.String, editors: Schema.Array(EditorId) },
    success: Schema.Union([KeybindingsSettingsMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ path, editors }) =>
        SettingsCoreApi.preferredEditor(editors).pipe(
          Effect.flatMap((editor) =>
            editor === null
              ? Effect.fail(msg("No editor is available to open this file."))
              : api
                  .openInEditor({ path, editor })
                  .pipe(Effect.mapError(SettingsCoreApi.coreErrorText)),
          ),
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (message) => KeybindingsSettingsMessage.FailedOpenFile({ message }),
          }),
        );
    }),
  );
}

/** Focuses the shortcut recorder as it appears, as the React row's autoFocus does. */
const FocusRecorder = Mount.make("FocusRecorder", { args: {} }, (node: HTMLInputElement) =>
  Effect.sync(() => node.focus()).pipe(Effect.as(Component.noop)),
);

const rowsCache = new WeakMap<object, Map<MFunctionType, ReadonlyArray<KeybindingRow>>>();
const noServerKey = {};

// Building the rows scans every binding against every other (~2ms for the defaults), and the view
// and update ask for them on every keystroke, so they're kept per server state and locale.
function allRows(
  server: CoreServerState | null,
  resolve: MFunctionType = mFallback,
): ReadonlyArray<KeybindingRow> {
  const cacheKey = server ?? noServerKey;
  const byLocale =
    rowsCache.get(cacheKey) ?? new Map<MFunctionType, ReadonlyArray<KeybindingRow>>();
  rowsCache.set(cacheKey, byLocale);
  const cached = byLocale.get(resolve);
  if (cached) return cached;
  const rows = buildKeybindingRows(
    mergeWithDefaultKeybindings(server?.keybindings ?? []),
    currentPlatform(),
    resolve,
  );
  byLocale.set(resolve, rows);
  return rows;
}

function findRow(model: KeybindingsSettingsModel, rowId: string): KeybindingRow | undefined {
  return allRows(model.server).find((row) => row.id === rowId);
}

function draftForRow(row: KeybindingRow, patch: Partial<KeybindingDraft>): KeybindingDraft {
  return {
    rowId: row.id,
    command: row.command,
    keyDraft: row.key,
    whenDraft: row.when,
    recording: false,
    editingWhen: false,
    ...patch,
  };
}

function saveArgs(input: {
  readonly command: string;
  readonly key: string;
  readonly when?: string | undefined;
  readonly replace?: KeybindingRow | undefined;
}) {
  const when = input.when?.trim();
  return {
    command: input.command,
    key: input.key.trim(),
    ...(when ? { when } : {}),
    ...(input.replace ? { replace: rowKeybindingTarget(input.replace) } : {}),
  };
}

function isBareEscape(press: {
  readonly key: string;
  readonly meta: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
}) {
  return press.key === "Escape" && !press.meta && !press.ctrl && !press.alt && !press.shift;
}

type H = Html.H<KeybindingsSettingsMessage>;
type Msg = KeybindingsSettingsMessage;

function ShortcutPill(h: H, row: KeybindingRow) {
  return KbdGroup(h).children(
    keybindingPillCaps(row.binding.shortcut, currentPlatform()).map((cap, index) =>
      Kbd(h).key(`${cap}-${index}`).class("text-[11px] text-foreground").children(cap),
    ),
  );
}

function KeyRecorder(h: H, m: MFunctionType, label: string, draft: KeybindingDraft) {
  // Keyed so the Save button appearing beside it keeps this element, and its focus.
  const input = h.input
    .key("recorder")
    .attr("data-keybinding-capture", "")
    .attr("aria-label", label)
    .attr("placeholder", draft.recording ? m(msg("Press shortcut")) : m(msg("Unassigned")))
    .class(inputClass({ size: "sm" }), "w-44! font-mono");
  return (draft.recording ? input.onMount(FocusRecorder({})) : input)
    .value(draft.recording ? "" : draft.keyDraft)
    .on("focus", KeybindingsSettingsMessage.FocusedRecorder())
    .on("blur", KeybindingsSettingsMessage.BlurredRecorder())
    .on("input", ({ value }) => KeybindingsSettingsMessage.UpdatedKeyDraft({ value }))
    .on(
      "keydown",
      (press) =>
        press.key === "Tab" && !draft.recording
          ? undefined
          : KeybindingsSettingsMessage.PressedKeyInRecorder({
              key: press.key,
              meta: press.meta,
              ctrl: press.ctrl,
              alt: press.alt,
              shift: press.shift,
            }),
      { preventDefault: true },
    );
}

type WhenNode = KeybindingWhenNode;

const setWhen = (node: WhenNode | undefined) =>
  KeybindingsSettingsMessage.UpdatedWhenDraft({ value: whenAstToExpression(node) });

function UnknownWhenWarning(h: H, m: MFunctionType, identifiers: ReadonlyArray<string>) {
  if (identifiers.length === 0) return null;
  const label =
    identifiers.length === 1
      ? m(msg("Unknown condition: {condition}", { condition: identifiers[0] }))
      : m(msg("Unknown conditions: {conditions}", { conditions: identifiers.join(", ") }));
  return Tooltip.Trigger(h, {
    key: `unknown-${identifiers.join(",")}`,
    label: m(
      msg(
        "T3 Code does not recognize this condition yet. It can still be saved, but it may not match unless the runtime provides it.",
      ),
    ),
    render: (trigger) =>
      trigger(h.span)
        .attr("tabindex", "0")
        .attr("aria-label", label)
        .class(
          "inline-flex size-4.5 shrink-0 items-center justify-center rounded-sm text-warning outline-none transition-colors hover:bg-warning/10 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-warning/25",
        )
        .children(CoreIcon(h, "triangleAlert", 14)),
  });
}

function WhenRemoveButton(h: H, label: string, path: string, onRemove: Msg, extra = "") {
  return Tooltip.Trigger(h, {
    key: `remove-${path}`,
    label,
    render: (trigger) =>
      Button(h, {
        element: trigger(h.button),
        variant: "ghost",
        size: "icon-sm",
        onPress: onRemove,
      })
        .attr("aria-label", label)
        .class("size-7", extra)
        .children(LucideIcon(h, Minus, { size: 14 }).attr("class", "size-3.5")),
  });
}

const branchLines = (h: H, depth: number) => {
  const line = depth === 0 ? "bg-border" : "bg-border/70";
  return [
    h.span.attr("aria-hidden", "true").class("absolute top-0 bottom-0 left-1.5 w-px", line),
    h.span.attr("aria-hidden", "true").class("absolute top-4 left-1.5 h-px w-2.5", line),
  ];
};

function AddWhenButtons(h: H, m: MFunctionType, onCondition: Msg, onGroup: Msg, primary = false) {
  return [
    Button(h, { variant: primary ? "default" : "outline", size: "compact", onPress: onCondition })
      .key("add-condition")
      .children(
        Icons.plus(h, 14),
        m(msg("Condition", { $context: "button, adds a when-clause condition" })),
      ),
    Button(h, { variant: "outline", size: "compact", onPress: onGroup })
      .key("add-group")
      .children(
        Icons.plus(h, 14),
        m(msg("Group", { $context: "button, adds a group of when-clause conditions" })),
      ),
  ];
}

/** apps/web's WhenExpressionNodeEditor: a condition, a negated group, or an and/or group. */
function WhenNodeEditor(
  h: H,
  m: MFunctionType,
  node: WhenNode,
  options: {
    readonly path: string;
    readonly depth: number;
    readonly variables: ReadonlyArray<string>;
    readonly onChange: (next: WhenNode) => Msg;
    readonly onRemove?: Msg | undefined;
  },
): Html.Element<Msg, never, Html.EventsOf<"div">, HTMLDivElement, "div"> {
  const { path, depth, variables, onChange, onRemove } = options;
  const removeLabel = m(whenNodeRemoveLabel(node, depth));
  const condition = whenConditionParts(node);
  if (condition) {
    const { identifier, negated } = condition;
    return h.div
      .class(
        "flex items-center gap-2 rounded-md border border-border/70 bg-background/60 px-2 py-2",
      )
      .children(
        Toggle(h, {
          variant: "outline",
          size: "compact",
          pressed: negated,
          onPressedChange: (next) => onChange(whenCondition(identifier, next)),
        })
          .key("not")
          .attr("aria-label", m(msg("Negate {condition}", { condition: identifier })))
          .class("min-w-10")
          .children(m(msg("Not", { $context: "logical negation toggle" }))),
        h.div.class("flex min-w-0 flex-1 items-center gap-1").children(
          CoreSelect(h, {
            key: `variable-${path}`,
            label: m(msg("Condition")),
            value: identifier,
            options: (variables.includes(identifier) ? variables : [identifier, ...variables]).map(
              (name) => ({ value: name, label: name }),
            ),
            onChange: (name) => onChange(whenCondition(name, negated)),
            width: "min-w-0 flex-1",
          }),
          UnknownWhenWarning(h, m, isKnownWhenVariable(identifier) ? [] : [identifier]),
        ),
        onRemove === undefined ? null : WhenRemoveButton(h, removeLabel, path, onRemove),
      );
  }
  if (node.type === "not") {
    return h.div
      .class(
        "space-y-2 rounded-lg border p-2",
        depth > 0 ? "border-border/50 bg-background/50" : "border-border/70 bg-muted/20",
      )
      .children(
        h.div.class("flex items-center gap-2").children(
          Toggle(h, {
            variant: "outline",
            size: "compact",
            pressed: true,
            onPressedChange: (pressed) => onChange(pressed ? node : node.node),
          })
            .key("not")
            .attr("aria-label", m(msg("Negate group")))
            .class("min-w-10")
            .children(m(msg("Not", { $context: "logical negation toggle" }))),
          onRemove === undefined
            ? null
            : WhenRemoveButton(h, removeLabel, path, onRemove, "ml-auto"),
        ),
        h.div.class("relative pl-4").children(
          ...branchLines(h, 1),
          WhenNodeEditor(h, m, node.node, {
            path: `${path}.0`,
            depth: depth + 1,
            variables,
            onChange: (next) => onChange({ type: "not", node: next }),
          }),
        ),
      );
  }
  const operator: WhenOperator = node.type === "or" ? "or" : "and";
  const children = flattenWhenChildren(node, operator);
  const rebuild = (next: ReadonlyArray<WhenNode>, nextOperator = operator) =>
    buildWhenExpressionGroup(next, nextOperator) ?? defaultWhenCondition();
  return h.div
    .class(
      "space-y-2 rounded-lg border p-2",
      depth > 0 ? "border-border/70 bg-background/55" : "border-border/60 bg-muted/10",
    )
    .children(
      h.div.class("flex flex-wrap items-center gap-2").children(
        CoreSelect(h, {
          key: `operator-${path}`,
          label: m(msg("Join conditions")),
          value: operator,
          options: [
            {
              value: "and",
              label: m(msg("and", { $context: "logical operator in a when clause" })),
            },
            { value: "or", label: m(msg("or", { $context: "logical operator in a when clause" })) },
          ],
          onChange: (next) => (next === operator ? undefined : onChange(rebuild(children, next))),
          width: "w-24",
        }),
        ...AddWhenButtons(
          h,
          m,
          onChange(rebuild([...children, defaultWhenCondition()])),
          onChange(rebuild([...children, defaultWhenGroup(operator === "and" ? "or" : "and")])),
        ),
        onRemove === undefined ? null : WhenRemoveButton(h, removeLabel, path, onRemove, "ml-auto"),
      ),
      h.div.class("space-y-2").children(
        children.map((child, index) =>
          h.div
            .key(`${path}.${index}`)
            .class("relative pl-4")
            .children(
              ...branchLines(h, depth),
              WhenNodeEditor(h, m, child, {
                path: `${path}.${index}`,
                depth: depth + 1,
                variables,
                onChange: (next) =>
                  onChange(rebuild(children.map((entry, at) => (at === index ? next : entry)))),
                onRemove: onChange(rebuild(children.filter((_, at) => at !== index))),
              }),
            ),
        ),
      ),
    );
}

/** apps/web's WhenExpressionBuilder: the expression field over its visual editor. */
function WhenEditor(h: H, m: MFunctionType, label: string, draft: KeybindingDraft) {
  const parsed = parseWhenDraft(draft.whenDraft);
  const error = parsed === null ? whenExpressionError(draft.whenDraft) : null;
  const unknown = parsed === null ? [] : unknownWhenVariables(draft.whenDraft);
  const variables = whenVariableOptions();
  const value = parsed ?? undefined;
  const addCondition = setWhen(
    value === undefined
      ? defaultWhenCondition()
      : { type: "and", left: value, right: defaultWhenCondition() },
  );
  const addGroup = setWhen(
    value === undefined
      ? defaultWhenGroup("or")
      : { type: "and", left: value, right: defaultWhenGroup("or") },
  );
  return h.div.class("w-[min(34rem,calc(100vw-2rem))] space-y-3").children(
    h.div
      .class("flex items-start justify-between gap-3")
      .children(
        h.div
          .class("min-w-0 text-sm font-medium text-foreground")
          .children(m(msg("When", { $context: "heading for keybinding conditions" }))),
        h.div
          .class("flex shrink-0 items-center gap-2")
          .children(...AddWhenButtons(h, m, addCondition, addGroup)),
      ),
    h.div.class("space-y-1.5").children(
      h.div.class("relative flex items-center").children(
        h.input
          .attr("type", "text")
          .attr("aria-label", label)
          .attr("placeholder", m(msg("Always")))
          .attr("spellcheck", "false")
          .attr("aria-invalid", error ? "true" : undefined)
          .class(
            inputClass({ size: "compact" }),
            "w-full font-mono",
            unknown.length > 0 ? "pe-8" : "",
          )
          .value(draft.whenDraft)
          .on("input", ({ value: next }) =>
            KeybindingsSettingsMessage.UpdatedWhenDraft({ value: next }),
          ),
        unknown.length > 0
          ? h.span.class("absolute end-2 flex").children(UnknownWhenWarning(h, m, unknown))
          : null,
      ),
      error
        ? h.div
            .class("flex items-center gap-1.5 text-2xs text-destructive")
            .children(LucideIcon(h, CircleX, { size: 14 }).attr("class", "size-3.5"), m(error))
        : null,
    ),
    h.div.class("relative").children(
      value !== undefined
        ? WhenNodeEditor(h, m, value, {
            path: "root",
            depth: 0,
            variables,
            onChange: setWhen,
            onRemove: setWhen(undefined),
          })
        : h.div
            .class("rounded-md border border-dashed border-border/80 bg-muted/15 p-3")
            .children(
              h.div
                .class("flex flex-wrap gap-2")
                .children(...AddWhenButtons(h, m, addCondition, addGroup, true)),
            ),
      error
        ? h.div
            .class(
              "pointer-events-none absolute inset-0 flex items-center justify-center rounded-lg border border-destructive/30 bg-background/75 p-4 text-center text-xs text-destructive backdrop-blur-xs",
            )
            .children(m(msg("Fix the expression above to continue editing visually.")))
        : null,
    ),
  );
}

function ConflictWarning(h: H, m: MFunctionType, labels: ReadonlyArray<string>) {
  if (labels.length === 0) return null;
  const description =
    labels.length === 1
      ? m(msg("Conflicts with {command}.", { command: labels[0] }))
      : labels.length > 3
        ? m(
            msg("Conflicts with {commands}, and more.", {
              commands: labels.slice(0, 3).join(", "),
            }),
          )
        : m(msg("Conflicts with {commands}.", { commands: labels.join(", ") }));
  const message = m(
    msg("{description} The most recent matching binding wins when both conditions can apply.", {
      description,
    }),
  );
  return h.span
    .attr("role", "img")
    .attr("aria-label", message)
    .attr("title", message)
    .class("inline-flex size-6 items-center justify-center text-warning")
    .children(CoreIcon(h, "triangleAlert", 14));
}

/** The when clause as a button that opens its editor; the draft's `editingWhen` opens it. */
function WhenControl(
  h: H,
  m: MFunctionType,
  options: {
    readonly rowId: string;
    readonly text: string;
    readonly editLabel: string;
    readonly expressionLabel: string;
    readonly draft: KeybindingDraft | null;
    readonly triggerClass?: string;
  },
) {
  const { draft } = options;
  return Popover.Root(h, {
    key: `when-${options.rowId}`,
    props: { open: draft?.editingWhen ?? false, side: "bottom", align: "start" },
    onEmit: Popover.events(h, {
      onOpen: () => KeybindingsSettingsMessage.PressedEditWhen({ rowId: options.rowId }),
      onClose: () => KeybindingsSettingsMessage.ClosedWhenEditor(),
    }),
    view: (popover) =>
      h.div.class("contents").children(
        Button(h, {
          variant: options.text ? "ghost" : "ghost-muted",
          size: "micro",
          element: popover.trigger({ element: h.button }),
        })
          .attr("aria-label", options.editLabel)
          .class("min-w-0 shrink", options.triggerClass ?? "")
          .children(
            h.span.class("truncate font-mono").children(options.text || m(msg("Always"))),
            h.span.class("flex shrink-0 opacity-60").children(Icons.chevronDown(h, 14)),
          ),
        Popover.Content(h, popover, {
          children: [draft ? WhenEditor(h, m, options.expressionLabel, draft) : null],
        }),
      ),
  });
}

function RowMenu(h: H, m: MFunctionType, row: KeybindingRow, open: boolean, saving: boolean) {
  const canReset = row.source === "Custom" && row.defaultKey !== null;
  const canUnassign = row.source === "Default" && !row.isUnassigned;
  const canRemove = row.source !== "Default" && !row.isUnassigned;
  const items = [
    ...(canReset ? [{ value: "reset", label: m(msg("Reset to default")) }] : []),
    ...(canUnassign
      ? [
          {
            value: "unassign",
            label: m(
              msg("Unassign", { $context: "verb, removes the key from a keyboard shortcut" }),
            ),
          },
        ]
      : []),
    ...(canRemove
      ? [{ value: "remove", label: m(msg("Remove", { $context: "verb, removes a keybinding" })) }]
      : []),
  ];
  if (items.length === 0) return null;
  const label = commandLabel(row.command, m);
  return Menu.Root(h, {
    key: row.id,
    props: { open, items, side: "bottom", align: "end" },
    onEmit: Menu.events(h, {
      onOpen: () => KeybindingsSettingsMessage.OpenedRowMenu({ rowId: row.id }),
      onClose: () => KeybindingsSettingsMessage.ClosedRowMenu(),
      onPick: (value) =>
        value === "reset"
          ? KeybindingsSettingsMessage.PressedReset({ rowId: row.id })
          : value === "unassign"
            ? KeybindingsSettingsMessage.PressedUnassign({ rowId: row.id })
            : value === "remove"
              ? KeybindingsSettingsMessage.PressedRemove({ rowId: row.id })
              : undefined,
    }),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "ghost-muted",
          size: "icon-sm",
          disabled: saving,
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", m(msg("Actions for {command}", { command: label })))
          .children(CoreIcon(h, "ellipsis", 14)),
        Menu.Popup(h, menu)
          .attr("aria-label", m(msg("Actions for {command}", { command: label })))
          .children(
            items.map((item) =>
              Menu.Item(h, menu, {
                value: item.value,
                variant: item.value === "reset" ? "default" : "destructive",
              })
                .key(item.value)
                .children(item.label),
            ),
          ),
      ),
  });
}

function KeybindingRowView(
  h: H,
  m: MFunctionType,
  model: KeybindingsSettingsModel,
  rows: ReadonlyArray<KeybindingRow>,
  row: KeybindingRow,
  anchorId: string | undefined,
) {
  const label = commandLabel(row.command, m);
  const draft = model.draft?.rowId === row.id ? model.draft : null;
  const dirty = draft !== null && (draft.keyDraft !== row.key || draft.whenDraft !== row.when);
  const conflicts = draft
    ? keybindingConflictLabels(
        rows,
        { rowId: row.id, key: draft.keyDraft, when: draft.whenDraft.trim() },
        currentPlatform(),
        m,
      )
    : row.conflicts;
  const showPill = draft === null || (!draft.recording && !dirty);
  const whenText = draft?.whenDraft ?? row.when;
  const canSave =
    dirty &&
    draft.keyDraft.trim().length > 0 &&
    parseKeybindingShortcut(draft.keyDraft.trim()) !== null &&
    whenExpressionError(draft.whenDraft) === null;
  return h.div
    .key(row.id)
    .attr("id", anchorId)
    .attr("title", row.command)
    .class("group/row")
    .children(
      SettingsRow(h, {
        m,
        title: label,
        badge:
          row.source === "Default"
            ? null
            : Badge(h).children(
                row.source === "Custom"
                  ? m(msg("Custom", { $context: "keybinding source badge" }))
                  : m(msg("Project", { $context: "keybinding source badge" })),
              ),
        description:
          row.isUnassigned && !dirty && !draft?.editingWhen
            ? m(msg("No keyboard shortcut assigned. Click Unassigned to set one."))
            : h.span.class("flex min-h-6 flex-col").children(
                h.span.class("flex h-6 items-center gap-1.5").children(
                  h.span
                    .class("text-xs leading-none text-muted-foreground/70")
                    .children(m(msg("When"))),
                  WhenControl(h, m, {
                    rowId: row.id,
                    text: whenText,
                    editLabel: m(msg("Edit when clause for {command}", { command: label })),
                    expressionLabel: m(msg("When expression for {command}", { command: label })),
                    draft,
                    triggerClass: "max-w-72",
                  }),
                ),
              ),
        control: h.div.class("flex flex-wrap items-center justify-end gap-1.5").children(
          ConflictWarning(h, m, conflicts),
          h.span
            .class(
              "flex items-center opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100",
            )
            .children(RowMenu(h, m, row, model.menuRowId === row.id, model.saving)),
          dirty
            ? Button(h, {
                size: "sm",
                disabled: model.saving || !canSave,
                onPress: KeybindingsSettingsMessage.PressedSave(),
              })
                .key("save")
                .children(model.saving ? m(msg("Saving")) : m(msg("Save", { $context: "verb" })))
            : null,
          showPill
            ? Button(h, {
                variant: "ghost",
                size: "sm",
                onPress: KeybindingsSettingsMessage.PressedEditShortcut({ rowId: row.id }),
              })
                .attr(
                  "aria-label",
                  m(
                    msg("Edit shortcut for {command}: {shortcut}", {
                      command: label,
                      shortcut: row.isUnassigned
                        ? m(
                            msg("Unassigned", {
                              $context: "keyboard shortcut with no key assigned",
                            }),
                          )
                        : formatShortcutLabel(row.binding.shortcut, currentPlatform()),
                    }),
                  ),
                )
                .class("-mr-1.5 px-1.5")
                .children(
                  row.isUnassigned
                    ? h.span.class("text-sm text-muted-foreground").children(
                        m(
                          msg("Unassigned", {
                            $context: "keyboard shortcut with no key assigned",
                          }),
                        ),
                      )
                    : ShortcutPill(h, row),
                )
            : KeyRecorder(h, m, m(msg("Keybinding for {command}", { command: label })), draft),
        ),
      }),
    );
}

/** apps/web's NewKeybindingCommandSelect: a searchable command list with each one's shortcuts. */
function CommandPicker(
  h: H,
  m: MFunctionType,
  model: KeybindingsSettingsModel,
  draft: KeybindingDraft,
) {
  const keybindings = mergeWithDefaultKeybindings(model.server?.keybindings ?? []);
  const shortcuts = keybindingCommandShortcuts(keybindings, currentPlatform());
  const query = model.commandQuery.trim().toLowerCase();
  const commands = keybindingCommandOptions(keybindings, m)
    .map((command) => ({ value: command, label: commandLabel(command, m) }))
    .filter(
      (command) =>
        query === "" || `${command.value} ${command.label}`.toLowerCase().includes(query),
    );
  const commandText = m(msg("Command"));
  const search = m(msg("Search", { $context: "search field placeholder" }));
  return Menu.Root(h, {
    key: "new-command",
    props: {
      open: model.commandMenuOpen,
      items: commands,
      side: "bottom",
      align: "start",
      query: model.commandQuery,
      // Matches the command id too, so the list is filtered here.
      filter: null,
      autoHighlight: true,
    },
    onEmit: (event) =>
      event._tag === "RequestedQuery"
        ? KeybindingsSettingsMessage.UpdatedCommandQuery({ query: event.query })
        : Menu.events(h, {
            onOpen: () => KeybindingsSettingsMessage.RequestedOpenCommandMenu(),
            onClose: () => KeybindingsSettingsMessage.RequestedCloseCommandMenu(),
            onPick: (command) => KeybindingsSettingsMessage.PickedNewCommand({ command }),
          })(event),
    view: (menu) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "outline",
          size: "sm",
          element: menu.trigger({ element: h.button }),
        })
          .attr("aria-label", commandText)
          .class("w-56 justify-between font-normal")
          .children(
            h.span
              .class("min-w-0 flex-1 truncate text-left")
              .children(draft.command ? commandLabel(draft.command, m) : commandText),
            h.span.class("-me-1 flex shrink-0 opacity-70").children(Icons.chevronDown(h, 14)),
          ),
        Menu.Popup(h, menu)
          .attr("aria-label", commandText)
          .class(
            "flex max-h-[min(var(--available-height),23rem)] w-96 flex-col overflow-hidden p-0",
          )
          .children(
            h.label
              .class("block min-w-0 shrink-0 cursor-text px-3 pt-2.5")
              .children(
                h.div
                  .class(
                    "relative flex -translate-y-px items-center border-b border-border/70 pb-1.5 transition-colors focus-within:border-ring",
                  )
                  .children(
                    h.span
                      .attr("aria-hidden", "true")
                      .class(
                        "pointer-events-none absolute top-1.5 left-0 flex text-muted-foreground/55",
                      )
                      .children(Icons.search(h, 16)),
                    menu
                      .input(
                        h.input
                          .attr("aria-label", search)
                          .attr("placeholder", search)
                          .class(
                            "h-6.5 w-full min-w-0 bg-transparent ps-5 text-sm leading-6.5 outline-none placeholder:text-muted-foreground",
                          )
                          .onMount(Menu.KeepEscapeInMenu({})),
                      )
                      .value(model.commandQuery),
                  ),
              ),
            commands.length === 0
              ? h.div
                  .class("p-2 text-center text-base text-muted-foreground sm:text-sm")
                  .children(m(msg("No results found.")))
              : null,
            menu.list(h.div.class("min-h-0 flex-1 overflow-y-auto p-1")).children(
              commands.map((command) => {
                const keys = shortcuts.get(command.value);
                return Menu.Item(h, menu, { value: command.value })
                  .key(command.value)
                  .children(
                    h.div.class("flex min-w-0 flex-1 items-center justify-between gap-3").children(
                      h.span.children(command.label),
                      keys === undefined
                        ? null
                        : h.span.class("flex shrink-0 flex-col items-end gap-1").children(
                            keys.map((shortcut) =>
                              Kbd(h)
                                .key(shortcut.id)
                                .attr("title", shortcut.when || undefined)
                                .children(shortcut.label),
                            ),
                          ),
                    ),
                  );
              }),
            ),
          ),
      ),
  });
}

function NewKeybindingRow(
  h: H,
  m: MFunctionType,
  model: KeybindingsSettingsModel,
  rows: ReadonlyArray<KeybindingRow>,
  draft: KeybindingDraft,
) {
  const label = draft.command ? commandLabel(draft.command, m) : null;
  const conflicts = keybindingConflictLabels(
    rows,
    { rowId: NEW_ROW_ID, key: draft.keyDraft, when: draft.whenDraft.trim() },
    currentPlatform(),
    m,
  );
  const canSave =
    draft.command.length > 0 &&
    parseKeybindingShortcut(draft.keyDraft.trim()) !== null &&
    whenExpressionError(draft.whenDraft) === null;
  const cancel = m(msg("Cancel new keybinding"));
  return Settings.Section(h, {
    title: m(msg("New keybinding")),
    hideTitle: true,
    children: [
      SettingsRow(h, {
        m,
        title: m(msg("New keybinding")),
        description: h.span.class("flex h-6 items-center gap-1.5").children(
          h.span
            .class("text-xs leading-none text-muted-foreground/70")
            .children(m(msg("When", { $context: "heading for keybinding conditions" }))),
          WhenControl(h, m, {
            rowId: NEW_ROW_ID,
            text: draft.whenDraft,
            editLabel:
              label === null
                ? m(msg("Edit when clause for new keybinding"))
                : m(msg("Edit when clause for {command}", { command: label })),
            expressionLabel:
              label === null
                ? m(msg("When expression for new keybinding"))
                : m(msg("When expression for {command}", { command: label })),
            draft,
          }),
        ),
        control: h.div.class("flex flex-wrap items-center gap-2").children(
          CommandPicker(h, m, model, draft),
          ConflictWarning(h, m, conflicts),
          KeyRecorder(
            h,
            m,
            label === null
              ? m(msg("Keybinding for new keybinding"))
              : m(msg("Keybinding for {command}", { command: label })),
            draft,
          ),
          Button(h, {
            size: "sm",
            disabled: model.saving || !canSave,
            onPress: KeybindingsSettingsMessage.PressedSave(),
          }).children(model.saving ? m(msg("Saving")) : m(msg("Save", { $context: "verb" }))),
          Tooltip.Trigger(h, {
            key: "cancel-new-keybinding",
            label: m(msg("Cancel")),
            render: (trigger) =>
              Button(h, {
                element: trigger(h.button),
                variant: "ghost-muted",
                size: "icon-sm",
                disabled: model.saving,
                onPress: KeybindingsSettingsMessage.PressedCancelEdit(),
              })
                .attr("aria-label", cancel)
                .children(Icons.x(h, 14)),
          }),
        ),
      }).class("bg-muted/15"),
    ],
  });
}

const initialModel: KeybindingsSettingsModel = {
  server: null,
  serverError: null,
  query: "",
  draft: null,
  menuRowId: null,
  commandMenuOpen: false,
  commandQuery: "",
  saving: false,
  error: null,
};

export const KeybindingsSettings = Html.component({
  name: "KeybindingsSettings",
  model: KeybindingsSettingsModel,
  message: KeybindingsSettingsMessage,
  // Optional so a page renders English when mounted without App, as in its tests.
  reads: { i18n: { owner: I18n, optional: true } },
})
  .make({
    init: () => initialModel,
    update: {
      ReceivedServerState: ($, { state }) => $.evolve({ server: state, serverError: null }),
      FailedServerState: ($, { message }) => $.evolve({ serverError: message }),
      UpdatedQuery: ($, { value }) => $.evolve({ query: value }),
      PressedEditShortcut: ($, { rowId }) => {
        const row = findRow($.model, rowId);
        if (!row) return $;
        const current = $.model.draft?.rowId === rowId ? $.model.draft : draftForRow(row, {});
        return $.evolve({ draft: { ...current, recording: true }, menuRowId: null });
      },
      PressedEditWhen: ($, { rowId }) => {
        if (rowId === NEW_ROW_ID) {
          return $.evolve({
            draft: (draft) => (draft === null ? draft : { ...draft, editingWhen: true }),
          });
        }
        const row = findRow($.model, rowId);
        if (!row) return $;
        const current = $.model.draft?.rowId === rowId ? $.model.draft : draftForRow(row, {});
        return $.evolve({ draft: { ...current, editingWhen: true }, menuRowId: null });
      },
      // Closing keeps the edited condition; a row left unchanged drops its draft.
      ClosedWhenEditor: ($) => {
        const draft = $.model.draft;
        if (!draft) return $;
        const row = findRow($.model, draft.rowId);
        const unchanged =
          row !== undefined && draft.keyDraft === row.key && draft.whenDraft === row.when;
        return $.evolve({
          draft: unchanged && !draft.recording ? null : { ...draft, editingWhen: false },
        });
      },
      PressedKeyInRecorder: ($, press) => {
        const draft = $.model.draft;
        if (!draft) return $;
        if (isBareEscape(press)) {
          const row = findRow($.model, draft.rowId);
          return draft.rowId === NEW_ROW_ID || !row
            ? $.evolve({ draft: { ...draft, recording: false } })
            : $.evolve({
                draft:
                  draft.editingWhen || draft.whenDraft !== row.when
                    ? { ...draft, keyDraft: row.key, recording: false }
                    : null,
              });
        }
        const next = keybindingFromKeyPress(press, currentPlatform());
        if (!next) return $;
        const row = findRow($.model, draft.rowId);
        // Giving an unassigned row a shortcut brings back its default condition.
        const whenDraft =
          row?.isUnassigned && draft.whenDraft === "false" ? row.defaultWhen : draft.whenDraft;
        return $.evolve({ draft: { ...draft, keyDraft: next, whenDraft, recording: false } });
      },
      UpdatedKeyDraft: ($, { value }) =>
        $.evolve({
          draft: (draft) => (draft === null ? draft : { ...draft, keyDraft: value }),
        }),
      FocusedRecorder: ($) =>
        $.evolve({ draft: (draft) => (draft === null ? draft : { ...draft, recording: true }) }),
      BlurredRecorder: ($) =>
        $.evolve({ draft: (draft) => (draft === null ? draft : { ...draft, recording: false }) }),
      UpdatedWhenDraft: ($, { value }) =>
        $.evolve({ draft: (draft) => (draft === null ? draft : { ...draft, whenDraft: value }) }),
      PressedCancelEdit: ($) => $.evolve({ draft: null, commandMenuOpen: false, commandQuery: "" }),
      PressedSave: ($) => {
        const draft = $.model.draft;
        if (!draft || draft.command.length === 0) return $;
        const replace = draft.rowId === NEW_ROW_ID ? undefined : findRow($.model, draft.rowId);
        return $.evolve({ saving: true, error: null }).run(
          SaveKeybinding.make(
            saveArgs({
              command: draft.command,
              key: draft.keyDraft,
              when: draft.whenDraft,
              replace,
            }),
          ),
        );
      },
      OpenedRowMenu: ($, { rowId }) => $.evolve({ menuRowId: rowId }),
      ClosedRowMenu: ($) => $.evolve({ menuRowId: null }),
      PressedReset: ($, { rowId }) => {
        const row = findRow($.model, rowId);
        if (!row?.defaultKey) return $;
        return $.evolve({ saving: true, error: null, menuRowId: null }).run(
          SaveKeybinding.make(
            saveArgs({
              command: row.command,
              key: row.defaultKey,
              when: row.defaultWhen,
              replace: row,
            }),
          ),
        );
      },
      PressedUnassign: ($, { rowId }) => {
        const row = findRow($.model, rowId);
        if (!row || row.source !== "Default") return $;
        return $.evolve({ saving: true, error: null, menuRowId: null }).run(
          SaveKeybinding.make(
            saveArgs({ command: row.command, key: row.key, when: "false", replace: row }),
          ),
        );
      },
      PressedRemove: ($, { rowId }) => {
        const row = findRow($.model, rowId);
        if (!row) return $;
        return $.evolve({ saving: true, error: null, menuRowId: null }).run(
          RemoveKeybinding.make(rowKeybindingTarget(row)),
        );
      },
      PressedAdd: ($) =>
        $.evolve({
          draft: {
            rowId: NEW_ROW_ID,
            command: "",
            keyDraft: "",
            whenDraft: "",
            recording: false,
            editingWhen: false,
          },
          menuRowId: null,
          // apps/web opens the command picker with the row, as Base UI's `defaultOpen`.
          commandMenuOpen: true,
          commandQuery: "",
        }),
      RequestedOpenCommandMenu: ($) => $.evolve({ commandMenuOpen: true }),
      RequestedCloseCommandMenu: ($) => $.evolve({ commandMenuOpen: false, commandQuery: "" }),
      UpdatedCommandQuery: ($, { query }) => $.evolve({ commandQuery: query }),
      PickedNewCommand: ($, { command }) =>
        $.evolve({
          draft: (draft) => (draft === null ? draft : { ...draft, command }),
          commandMenuOpen: false,
          commandQuery: "",
        }),
      SucceededSaveKeybinding: ($) => $.evolve({ saving: false, draft: null }),
      FailedSaveKeybinding: ($, { message }) => $.evolve({ saving: false, error: message }),
      PressedOpenFile: ($) => {
        const server = $.model.server;
        if (!server || server.availableEditors.length === 0) return $;
        return $.run(
          OpenKeybindingsFile.make({
            path: server.keybindingsConfigPath,
            editors: server.availableEditors,
          }),
        );
      },
      FailedOpenFile: ($, { message }) =>
        $.evolve({ error: msg("Unable to open keybindings file. {message}", { message }) }),
    },
    subscriptions: () => [
      Subscription.make(
        "server-state",
        Stream.unwrap(
          Effect.map(SettingsCoreApi.SettingsCoreApi, (api) =>
            api.serverState.pipe(
              Stream.map((state) => KeybindingsSettingsMessage.ReceivedServerState({ state })),
              Stream.catch((error) =>
                Stream.succeed(
                  KeybindingsSettingsMessage.FailedServerState({
                    message: SettingsCoreApi.coreErrorText(error),
                  }),
                ),
              ),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n?.locale);
      const rows = allRows(model.server, m);
      const filtered = filterKeybindingRows(rows, model.query, m);
      const groups = groupKeybindingRows(filtered);
      const anchors = new Map<string, string>();
      const anchored = new Set<string>();
      for (const row of filtered) {
        const anchor = keybindingSearchAnchorId(row.command);
        if (anchored.has(anchor)) continue;
        anchored.add(anchor);
        anchors.set(row.id, anchor);
      }
      const canWrite = model.server !== null;
      const canOpenFile = canWrite && (model.server?.availableEditors.length ?? 0) > 0;
      const browserNotice = m(
        msg("The browser may claim some shortcuts first. The desktop app receives them all."),
      );
      return Settings.Page(h).children(
        model.error ? Alert(h, { variant: "error" }).children(resolveCopy(m, model.error)) : null,
        Settings.Section(h, {
          id: "keybindings",
          title: m(msg("Keybindings")),
          headerAction: isElectron
            ? null
            : h.span
                .attr("role", "img")
                .attr("aria-label", browserNotice)
                .attr("title", browserNotice)
                .class("inline-flex size-6 items-center justify-center text-warning")
                .children(CoreIcon(h, "triangleAlert", 14)),
          children: [
            h.div.class("flex flex-wrap items-center gap-2 px-3 py-3 sm:px-4").children(
              // Escape clears a query instead of closing Settings, as apps/web's field does.
              SearchInput(h, {
                value: model.query,
                onUpdate: (value) => KeybindingsSettingsMessage.UpdatedQuery({ value }),
                label: m(msg("Search keybindings")),
                placeholder: m(msg("Search keybindings")),
                clearOnEscape: true,
                resolve: m,
              }).class(
                "h-auto min-w-0 basis-full sm:h-auto **:[input]:h-9 sm:basis-0 sm:flex-1 sm:**:[input]:h-8",
              ),
              Button(h, {
                variant: "outline",
                disabled: model.draft?.rowId === NEW_ROW_ID || !canWrite,
                onPress: KeybindingsSettingsMessage.PressedAdd(),
              }).children(Icons.plus(h, 13), m(msg("Add keybinding"))),
              Tooltip.Trigger(h, {
                key: "open-keybindings-file",
                label: m(msg("Open keybindings.json")),
                render: (trigger) =>
                  Button(h, {
                    element: trigger(h.button),
                    variant: "outline",
                    size: "icon",
                    disabled: !canOpenFile,
                    onPress: KeybindingsSettingsMessage.PressedOpenFile(),
                  })
                    .attr("aria-label", m(msg("Open keybindings.json")))
                    .children(CoreIcon(h, "fileJson", 15)),
              }),
            ),
          ],
        }),
        model.server === null
          ? h.p
              .class("text-xs text-muted-foreground")
              .children(
                model.serverError
                  ? m(msg("Connect an environment to change keybindings."))
                  : m(msg("Loading keybindings…")),
              )
          : null,
        model.server && model.server.keybindingIssues.length > 0
          ? Alert(h, { variant: "error" }).children(model.server.keybindingIssues.join(" "))
          : null,
        h.div.class("flex flex-col gap-8").children(
          model.draft?.rowId === NEW_ROW_ID
            ? NewKeybindingRow(h, m, model, rows, model.draft)
            : null,
          groups.length > 0
            ? groups.map((group) =>
                h.div.key(group.id).children(
                  Settings.Section(h, {
                    id: `keybinding-group-${group.id}`,
                    title: m(group.title),
                    children: group.rows.map((row) =>
                      KeybindingRowView(h, m, model, rows, row, anchors.get(row.id)),
                    ),
                  }),
                ),
              )
            : h.div
                .class("rounded-xl border border-border")
                .children(Empty(h, { title: m(msg("No keybindings match your search.")) })),
        ),
      );
    },
  })
  .pipe(
    Component.provide(SaveKeybinding.layer),
    Component.provide(RemoveKeybinding.layer),
    Component.provide(OpenKeybindingsFile.layer),
  );
