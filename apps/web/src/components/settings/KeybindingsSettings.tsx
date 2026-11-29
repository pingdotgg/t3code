import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m as resolveMessage } from "~/i18n/messages";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentsWithScope, readEnvironmentScope } from "../../state/session";
import {
  ChevronDownIcon,
  CircleXIcon,
  EllipsisIcon,
  FileJsonIcon,
  MinusIcon,
  PlusIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useScrollingWorkspacesEnabled } from "../../hooks/useSettings";
import { isScrollingWorkspaceCommand } from "../../layout/layoutBehavior";
import { useLayoutPageLocation } from "../../layout/pageNavigation";
import {
  type KeyboardEvent,
  type ReactNode,
  useDeferredValue,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ServerRemoveKeybindingInput,
  type ServerUpsertKeybindingInput,
} from "@t3tools/contracts";
import {
  mergeWithDefaultKeybindings,
  parseKeybindingWhenExpression,
} from "@t3tools/shared/keybindings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { isElectron } from "../../env";
import { useOpenInPreferredEditor } from "../../editorPreferences";
import { formatShortcutKeyParts, formatShortcutLabel } from "../../keybindings";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { useSettingsScope } from "./SettingsScopeContext";
import { useClientSettings } from "../../hooks/useSettings";
import { Badge } from "../ui/badge";
import { Skeleton } from "../ui/skeleton";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd, KbdGroup } from "../ui/kbd";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import {
  Combobox,
  ComboboxTrigger,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxEmpty,
  ComboboxList,
  ComboboxItem,
} from "../ui/combobox";
import {
  SelectButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Toggle } from "../ui/toggle";
import { toastManager } from "../ui/toast";
import {
  buildKeybindingRows,
  filterKeybindingRows,
  buildKeybindingCommandOptions,
  buildWhenVariableOptions,
  commandLabel,
  DEFAULT_WHEN_VARIABLE,
  isKnownWhenVariable,
  keybindingConflictLabels,
  keybindingFromKeyboardEvent,
  parseWhenExpressionDraft,
  type KeybindingCommandOption,
  type KeybindingRow,
  type WhenVariableOption,
  unknownWhenVariables,
  whenAstToExpression,
  whenNodeRemoveLabel,
} from "./KeybindingsSettings.logic";
import {
  SettingsNoMatches,
  SettingsPageContainer,
  SettingsSearchField,
  SettingsSearchTarget,
  useSettingsSearchTargetId,
  SettingsSection,
  SettingsToolbar,
} from "./settingsLayout";
import { keybindingSearchAnchorId, useSearchableSetting } from "./settingsSearch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useAtomCommand } from "../../state/use-atom-command";

function KeybindingPill({
  shortcut,
  title,
}: {
  shortcut: KeybindingShortcut;
  title?: string | undefined;
}) {
  const parts = formatShortcutKeyParts(shortcut);
  return (
    <KbdGroup title={title}>
      {parts.map((part, index) => (
        <Kbd key={index === parts.length - 1 ? "key" : part}>{part}</Kbd>
      ))}
    </KbdGroup>
  );
}

type BooleanOperator = "and" | "or";

function flattenWhenChildren(
  node: KeybindingWhenNode,
  operator: BooleanOperator,
): KeybindingWhenNode[] {
  if (node.type !== operator) return [node];
  return [
    ...flattenWhenChildren(node.left, operator),
    ...flattenWhenChildren(node.right, operator),
  ];
}

function buildWhenExpressionGroup(
  children: readonly KeybindingWhenNode[],
  operator: BooleanOperator,
): KeybindingWhenNode | undefined {
  const first = children[0];
  if (!first) return undefined;
  return children.slice(1).reduce<KeybindingWhenNode>(
    (left, right) => ({
      type: operator,
      left,
      right,
    }),
    first,
  );
}

function conditionParts(node: KeybindingWhenNode): { identifier: string; negated: boolean } | null {
  if (node.type === "identifier") return { identifier: node.name, negated: false };
  if (node.type === "not" && node.node.type === "identifier") {
    return { identifier: node.node.name, negated: true };
  }
  return null;
}

function setConditionIdentifier(node: KeybindingWhenNode, identifier: string): KeybindingWhenNode {
  const parts = conditionParts(node);
  if (!parts) return node;
  const next: KeybindingWhenNode = { type: "identifier", name: identifier };
  return parts.negated ? { type: "not", node: next } : next;
}

function setConditionNegated(node: KeybindingWhenNode, negated: boolean): KeybindingWhenNode {
  const parts = conditionParts(node);
  if (!parts) return negated ? { type: "not", node } : node;
  const identifier: KeybindingWhenNode = { type: "identifier", name: parts.identifier };
  return negated ? { type: "not", node: identifier } : identifier;
}

function defaultWhenCondition(): KeybindingWhenNode {
  return { type: "identifier", name: DEFAULT_WHEN_VARIABLE };
}

function defaultWhenGroup(operator: BooleanOperator = "and"): KeybindingWhenNode {
  return {
    type: operator,
    left: defaultWhenCondition(),
    right: { type: "not", node: defaultWhenCondition() },
  };
}

function WarningTooltipIcon({
  label,
  focusable = true,
  className,
  children,
}: {
  label: string;
  focusable?: boolean;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={focusable ? 0 : undefined}
          aria-label={label}
          className={cn(
            "inline-flex size-5 shrink-0 items-center justify-center rounded-kbd text-warning-foreground outline-none transition-colors hover:bg-warning/10 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-warning/25",
            className,
          )}
        />
      }
      label={children}
    >
      <TriangleAlertIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function UnknownWhenVariableWarning({
  identifiers,
  focusable = true,
}: {
  identifiers: ReadonlyArray<string>;
  focusable?: boolean;
}) {
  const gt = useGT();
  if (identifiers.length === 0) return null;
  const label =
    identifiers.length === 1
      ? gt("Unknown condition: {condition}", { condition: identifiers[0] })
      : gt("Unknown conditions: {conditions}", { conditions: identifiers.join(", ") });

  return (
    <WarningTooltipIcon label={label} focusable={focusable} className="size-4.5">
      <T>
        T3 Code does not recognize this condition yet. It can still be saved, but it may not match
        unless the runtime provides it.
      </T>
    </WarningTooltipIcon>
  );
}

function KeybindingConflictWarning({ labels }: { labels: ReadonlyArray<string> }) {
  const gt = useGT();
  if (labels.length === 0) return null;
  const description =
    labels.length === 1
      ? gt("Conflicts with {command}.", { command: labels[0] })
      : labels.length > 3
        ? gt("Conflicts with {commands}, and more.", { commands: labels.slice(0, 3).join(", ") })
        : gt("Conflicts with {commands}.", { commands: labels.slice(0, 3).join(", ") });

  return (
    <WarningTooltipIcon label={description}>
      {description} <T>The most recent matching binding wins when both conditions can apply.</T>
    </WarningTooltipIcon>
  );
}

function WhenVariableSelect({
  value,
  variables,
  unknownIdentifiers,
  onChange,
}: {
  value: string;
  variables: ReadonlyArray<WhenVariableOption>;
  unknownIdentifiers?: ReadonlyArray<string>;
  onChange: (value: string) => void;
}) {
  const gt = useGT();
  const selected = variables.find((option) => option === value);
  const options =
    selected || variables.some((option) => option === value) ? variables : [value, ...variables];

  return (
    <Select value={value} onValueChange={(nextValue) => nextValue && onChange(nextValue)}>
      <SelectTrigger size="compact" className="min-w-0 flex-1">
        <SelectValue placeholder={gt("Condition")} />
        {unknownIdentifiers && unknownIdentifiers.length > 0 ? (
          <UnknownWhenVariableWarning identifiers={unknownIdentifiers} focusable={false} />
        ) : null}
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} matchTriggerWidth={false} className="max-h-72">
        {options.map((option) => (
          <SelectItem key={option} value={option} className="w-full">
            <span className="truncate">{option}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function WhenExpressionRemoveButton({
  label,
  className,
  onRemove,
}: {
  label: string;
  className?: string | undefined;
  onRemove: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className={cn("size-7", className)}
            aria-label={label}
            onClick={onRemove}
          />
        }
      >
        <MinusIcon aria-hidden className="size-3.5" />
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

function WhenExpressionNodeEditor({
  node,
  variables,
  depth = 0,
  onChange,
  onRemove,
}: {
  node: KeybindingWhenNode;
  variables: ReadonlyArray<WhenVariableOption>;
  depth?: number;
  onChange: (node: KeybindingWhenNode) => void;
  onRemove?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const condition = conditionParts(node);

  if (condition) {
    const unknownIdentifiers = isKnownWhenVariable(condition.identifier)
      ? []
      : [condition.identifier];

    return (
      <div className="flex items-center gap-2 rounded-row surface-well px-2 py-2">
        <Toggle
          pressed={condition.negated}
          onPressedChange={(pressed) => onChange(setConditionNegated(node, pressed))}
          aria-label={gt("Negate {condition}", { condition: condition.identifier })}
          variant="outline"
          size="compact"
          className="min-w-10"
        >
          {gt("Not", { $context: "logical negation toggle" })}
        </Toggle>
        <WhenVariableSelect
          value={condition.identifier}
          variables={variables}
          unknownIdentifiers={unknownIdentifiers}
          onChange={(value) => onChange(setConditionIdentifier(node, value))}
        />
        {onRemove ? (
          <WhenExpressionRemoveButton
            label={whenNodeRemoveLabel(node, depth, m)}
            onRemove={onRemove}
          />
        ) : null}
      </div>
    );
  }

  if (node.type === "not") {
    return (
      <div
        className={cn(
          "space-y-2 rounded-control border border-border/50 surface-card-settings p-2",
          depth > 0 && "surface-well",
        )}
      >
        <div className="flex items-center gap-2">
          <Toggle
            pressed
            onPressedChange={(pressed) => onChange(pressed ? node : node.node)}
            aria-label={gt("Negate group")}
            variant="outline"
            size="compact"
            className="min-w-10"
          >
            {gt("Not", { $context: "logical negation toggle" })}
          </Toggle>
          {onRemove ? (
            <WhenExpressionRemoveButton
              label={whenNodeRemoveLabel(node, depth, m)}
              className="ml-auto"
              onRemove={onRemove}
            />
          ) : null}
        </div>
        <div className="relative pl-4">
          <span className="absolute top-0 bottom-0 left-1.5 w-px bg-border/70" aria-hidden />
          <span className="absolute top-4 left-1.5 h-px w-2.5 bg-border/70" aria-hidden />
          <WhenExpressionNodeEditor
            node={node.node}
            variables={variables}
            depth={depth + 1}
            onChange={(next) => onChange({ type: "not", node: next })}
          />
        </div>
      </div>
    );
  }

  const operator: BooleanOperator = node.type === "or" ? "or" : "and";
  const children = flattenWhenChildren(node, operator);
  const childKeyCounts = new Map<string, number>();
  const childEntries = children.map((child) => {
    const baseKey = `${child.type}-${whenAstToExpression(child)}`;
    const count = childKeyCounts.get(baseKey) ?? 0;
    childKeyCounts.set(baseKey, count + 1);
    return { child, key: count === 0 ? baseKey : `${baseKey}-${count}` };
  });

  const updateChild = (target: KeybindingWhenNode, next: KeybindingWhenNode) => {
    let didUpdate = false;
    const nextChildren = children.map((child) => {
      if (!didUpdate && child === target) {
        didUpdate = true;
        return next;
      }
      return child;
    });
    const nextNode = buildWhenExpressionGroup(nextChildren, operator);
    if (nextNode) onChange(nextNode);
  };

  const removeChild = (target: KeybindingWhenNode) => {
    let didRemove = false;
    const nextChildren = children.filter((child) => {
      if (!didRemove && child === target) {
        didRemove = true;
        return false;
      }
      return true;
    });
    const nextNode = buildWhenExpressionGroup(nextChildren, operator);
    if (nextNode) {
      onChange(nextNode);
    } else {
      onChange(defaultWhenCondition());
    }
  };

  const setOperator = (nextOperator: BooleanOperator) => {
    if (nextOperator === operator) return;
    const nextNode = buildWhenExpressionGroup(children, nextOperator);
    if (nextNode) onChange(nextNode);
  };

  const addCondition = () => {
    const nextNode = buildWhenExpressionGroup([...children, defaultWhenCondition()], operator);
    if (nextNode) onChange(nextNode);
  };

  const addGroup = () => {
    const nestedOperator: BooleanOperator = operator === "and" ? "or" : "and";
    const group: KeybindingWhenNode = {
      type: nestedOperator,
      left: defaultWhenCondition(),
      right: { type: "not", node: defaultWhenCondition() },
    };
    const nextNode = buildWhenExpressionGroup([...children, group], operator);
    if (nextNode) onChange(nextNode);
  };

  return (
    <div
      className={cn(
        "space-y-2 rounded-control border border-border/50 surface-card-settings p-2",
        depth > 0 && "surface-well",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Select value={operator} onValueChange={(value) => setOperator(value as BooleanOperator)}>
          <SelectTrigger size="compact" className="w-24">
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false} matchTriggerWidth={false}>
            <SelectItem value="and">
              {gt("and", { $context: "logical operator in a when clause" })}
            </SelectItem>
            <SelectItem value="or">
              {gt("or", { $context: "logical operator in a when clause" })}
            </SelectItem>
          </SelectContent>
        </Select>
        <Button type="button" variant="secondary" size="compact" onClick={addCondition}>
          <PlusIcon className="size-3.5" />
          {gt("Condition", { $context: "button, adds a when-clause condition" })}
        </Button>
        <Button type="button" variant="secondary" size="compact" onClick={addGroup}>
          <PlusIcon className="size-3.5" />
          {gt("Group", { $context: "button, adds a group of when-clause conditions" })}
        </Button>
        {onRemove ? (
          <WhenExpressionRemoveButton
            label={whenNodeRemoveLabel(node, depth, m)}
            className="ml-auto"
            onRemove={onRemove}
          />
        ) : null}
      </div>
      <div className="space-y-2">
        {childEntries.map(({ child, key }) => (
          <div key={key} className="relative pl-4">
            <span
              className={cn(
                "absolute top-0 bottom-0 left-1.5 w-px",
                depth === 0 ? "bg-border" : "bg-border/70",
              )}
              aria-hidden
            />
            <span
              className={cn(
                "absolute top-4 left-1.5 h-px w-2.5",
                depth === 0 ? "bg-border" : "bg-border/70",
              )}
              aria-hidden
            />
            <WhenExpressionNodeEditor
              node={child}
              variables={variables}
              depth={depth + 1}
              onChange={(next) => updateChild(child, next)}
              onRemove={() => removeChild(child)}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

function WhenExpressionBuilder({
  value,
  variables,
  onChange,
  onValidityChange,
}: {
  value: KeybindingWhenNode | undefined;
  variables: ReadonlyArray<WhenVariableOption>;
  onChange: (value: KeybindingWhenNode | undefined) => void;
  onValidityChange?: (valid: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const expression = whenAstToExpression(value);
  const [expressionDraft, setExpressionDraft] = useState(expression);
  const parseResult = parseWhenExpressionDraft(expressionDraft, m);
  const parseError = parseResult.ok ? null : parseResult.message;
  const hasParseError = parseError !== null;
  const unknownIdentifiers = parseResult.ok ? unknownWhenVariables(parseResult.value) : [];

  const updateExpressionDraft = (nextExpression: string) => {
    setExpressionDraft(nextExpression);
    const nextResult = parseWhenExpressionDraft(nextExpression, m);
    onValidityChange?.(nextResult.ok);
    if (nextResult.ok) {
      onChange(nextResult.value);
    }
  };

  const updateExpressionValue = (nextValue: KeybindingWhenNode | undefined) => {
    setExpressionDraft(whenAstToExpression(nextValue));
    onValidityChange?.(true);
    onChange(nextValue);
  };

  const addRootCondition = () => {
    if (!value) {
      updateExpressionValue(defaultWhenCondition());
      return;
    }
    updateExpressionValue({ type: "and", left: value, right: defaultWhenCondition() });
  };

  const addRootGroup = () => {
    const group = defaultWhenGroup("or");
    if (!value) {
      updateExpressionValue(group);
      return;
    }
    updateExpressionValue({ type: "and", left: value, right: group });
  };

  return (
    <div className="w-[min(34rem,calc(100vw-2rem))] space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-label text-strong-foreground">
            {gt("When", { $context: "heading for keybinding conditions" })}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={hasParseError}
            onClick={addRootCondition}
          >
            <PlusIcon className="size-3.5" />
            {gt("Condition", { $context: "button, adds a when-clause condition" })}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="compact"
            disabled={hasParseError}
            onClick={addRootGroup}
          >
            <PlusIcon className="size-3.5" />
            {gt("Group", { $context: "button, adds a group of when-clause conditions" })}
          </Button>
        </div>
      </div>

      <div className="space-y-1.5">
        <InputGroup>
          <InputGroupInput
            value={expressionDraft}
            onChange={(event) => updateExpressionDraft(event.currentTarget.value)}
            placeholder={gt("Always")}
            aria-invalid={hasParseError}
            aria-label={gt("When expression")}
            size="compact"
            font="mono"
          />
          {unknownIdentifiers.length > 0 ? (
            <InputGroupAddon align="inline-end">
              <UnknownWhenVariableWarning identifiers={unknownIdentifiers} />
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        {parseError ? (
          <div className="flex items-center gap-1.5 text-caption text-destructive">
            <CircleXIcon className="size-3.5" />
            {parseError}
          </div>
        ) : null}
      </div>

      <div className="relative">
        <div inert={hasParseError}>
          {value ? (
            <WhenExpressionNodeEditor
              node={value}
              variables={variables}
              onChange={updateExpressionValue}
              onRemove={() => updateExpressionValue(undefined)}
            />
          ) : (
            <div className="rounded-row border border-dashed border-border/50 surface-card-settings p-3">
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="compact" onClick={addRootCondition}>
                  <PlusIcon className="size-3.5" />
                  {gt("Condition", { $context: "button, adds a when-clause condition" })}
                </Button>
                <Button type="button" variant="secondary" size="compact" onClick={addRootGroup}>
                  <PlusIcon className="size-3.5" />
                  {gt("Group", { $context: "button, adds a group of when-clause conditions" })}
                </Button>
              </div>
            </div>
          )}
        </div>
        {parseError ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-lg border border-destructive/30 bg-popover p-4 text-center text-meta text-destructive">
            <T>Fix the expression above to continue editing visually.</T>
          </div>
        ) : null}
      </div>
    </div>
  );
}

type KeybindingRowDraftState = {
  keyDraft: string;
  whenDraft: KeybindingWhenNode | undefined;
  isRecording: boolean;
  isWhenDraftValid: boolean;
};

function createKeybindingRowDraft(row: KeybindingRow): KeybindingRowDraftState {
  return {
    keyDraft: row.key,
    whenDraft: row.binding.whenAst,
    isRecording: false,
    isWhenDraftValid: true,
  };
}

function keybindingRowDraftReducer(
  state: KeybindingRowDraftState,
  patch: Partial<KeybindingRowDraftState>,
): KeybindingRowDraftState {
  return { ...state, ...patch };
}

function rowKeybindingTarget(row: KeybindingRow): ServerRemoveKeybindingInput {
  return {
    command: row.command,
    key: row.key,
    ...(row.when.trim().length > 0 ? { when: row.when } : {}),
  };
}

// Esc with a modifier is not a cancel.
function isBareEscape(event: KeyboardEvent<HTMLInputElement>) {
  return (
    event.key === "Escape" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
  );
}

function useKeybindingRowEditor({
  row,
  allRows,
  onSave,
  initialRecording = false,
}: {
  row: KeybindingRow;
  allRows: ReadonlyArray<KeybindingRow>;
  onSave: (input: ServerUpsertKeybindingInput) => void;
  initialRecording?: boolean;
}) {
  const m = useMessages();
  const [draft, setDraft] = useReducer(keybindingRowDraftReducer, {
    ...createKeybindingRowDraft(row),
    isRecording: initialRecording,
  });
  const pillRef = useRef<HTMLButtonElement>(null);
  const { keyDraft, whenDraft, isRecording, isWhenDraftValid } = draft;
  const whenDraftExpression = whenAstToExpression(whenDraft);
  const isDirty = keyDraft !== row.key || whenDraftExpression !== row.when;
  const conflictLabels = keybindingConflictLabels(
    allRows,
    {
      rowId: row.id,
      key: keyDraft,
      when: whenDraftExpression,
    },
    navigator.platform,
    m,
  );

  // Giving an unassigned row a shortcut brings back its default condition.
  const setKeyDraft = (next: string, patch: Partial<KeybindingRowDraftState> = {}) =>
    setDraft({
      ...patch,
      keyDraft: next,
      ...(row.isUnassigned && whenDraftExpression === "false"
        ? { whenDraft: parseKeybindingWhenExpression(row.defaultWhen) ?? undefined }
        : {}),
    });

  const save = () => {
    onSave({
      command: row.command,
      key: keyDraft,
      when: whenDraftExpression.trim().length > 0 ? whenDraftExpression : undefined,
      replace: rowKeybindingTarget(row),
    });
  };

  const captureKeybinding = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Tab" && !isRecording) return;
    event.preventDefault();
    // An unhandled Escape closes the settings page.
    if (event.key === "Escape") event.stopPropagation();
    if (isBareEscape(event)) {
      const field = event.currentTarget;
      flushSync(() =>
        setDraft({
          keyDraft: row.key,
          isRecording: false,
          ...(row.isUnassigned && whenDraftExpression === row.defaultWhen
            ? { whenDraft: parseKeybindingWhenExpression(row.when) ?? undefined }
            : {}),
        }),
      );
      // The field may unmount for the pill; focus would otherwise drop to the page.
      if (pillRef.current) pillRef.current.focus();
      else field.blur();
      return;
    }
    const next = keybindingFromKeyboardEvent(event.nativeEvent, navigator.platform, {
      layoutCharacter: true,
    });
    if (!next) return;
    setKeyDraft(next, { isRecording: false });
  };

  return {
    keyDraft,
    whenDraft,
    isRecording,
    isWhenDraftValid,
    whenDraftExpression,
    isDirty,
    conflictLabels,
    setDraft,
    setKeyDraft,
    save,
    captureKeybinding,
    pillRef,
  };
}

type KeybindingRowEditor = ReturnType<typeof useKeybindingRowEditor>;

interface KeybindingRowActions {
  allRows: ReadonlyArray<KeybindingRow>;
  variables: ReadonlyArray<WhenVariableOption>;
  onSave: (input: ServerUpsertKeybindingInput) => void;
  onReset: (row: KeybindingRow) => void;
  onUnassign: (row: KeybindingRow) => void;
  onRemove: (row: KeybindingRow) => void;
}

type KeybindingRowProps = KeybindingRowActions & {
  row: KeybindingRow;
  isSaving: boolean;
  anchorId?: string | undefined;
};

/** Shortcut pill that turns into a capture input when clicked. */
function KeybindingKeyControl({
  row,
  editor,
}: {
  row: KeybindingRow;
  editor: KeybindingRowEditor;
}) {
  const { keyDraft, isRecording, isDirty, setDraft, setKeyDraft, captureKeybinding, pillRef } =
    editor;
  const gt = useGT();
  const m = useMessages();
  const showPill = !isRecording && keyDraft === row.key && row.key.length > 0 && !isDirty;

  return showPill ? (
    <button
      ref={pillRef}
      type="button"
      onClick={() => setDraft({ isRecording: true })}
      aria-label={gt("Edit shortcut for {command}: {shortcut}", {
        command: commandLabel(row.command, m),
        shortcut: row.isUnassigned
          ? gt("Unassigned", { $context: "keyboard shortcut with no key assigned" })
          : formatShortcutLabel(row.binding.shortcut),
      })}
      className="-ml-1.5 inline-flex h-7 max-w-full cursor-pointer items-center rounded-md border border-transparent px-1.5 outline-none transition-colors hover:border-border/70 hover:surface-ghost-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {row.isUnassigned ? (
        <span className="text-body text-muted-foreground">
          <T context="keyboard shortcut with no key assigned">Unassigned</T>
        </span>
      ) : (
        <KeybindingPill shortcut={row.binding.shortcut} />
      )}
    </button>
  ) : (
    <Input
      data-keybinding-capture=""
      autoFocus={isRecording}
      aria-label={gt("Keybinding for {command}", { command: commandLabel(row.command, m) })}
      value={isRecording ? "" : keyDraft}
      placeholder={isRecording ? gt("Press shortcut") : gt("Unassigned")}
      size="sm"
      font="mono"
      onFocus={() => setDraft({ isRecording: true })}
      onBlur={() => setDraft({ isRecording: false })}
      onChange={(event) => setKeyDraft(event.currentTarget.value)}
      onKeyDown={captureKeybinding}
    />
  );
}

function WhenClauseControl({
  editLabel,
  expression,
  value,
  variables,
  onChange,
  onValidityChange,
  defaultOpen = false,
}: {
  editLabel: string;
  expression: string;
  value: KeybindingWhenNode | undefined;
  variables: ReadonlyArray<WhenVariableOption>;
  onChange: (value: KeybindingWhenNode | undefined) => void;
  onValidityChange: (valid: boolean) => void;
  defaultOpen?: boolean;
}) {
  // Closing unmounts the builder, which drops an unparsed draft and keeps the last valid value.
  const gt = useGT();
  const handleOpenChange = (open: boolean) => {
    if (!open) onValidityChange(true);
  };

  return (
    <Popover defaultOpen={defaultOpen} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            variant={expression ? "ghost" : "ghost-muted"}
            size="micro"
            className="min-w-0 shrink"
          />
        }
        aria-label={editLabel}
      >
        <span
          className={cn(
            "truncate font-mono font-normal",
            expression ? "text-muted-foreground" : "text-dim-foreground",
          )}
        >
          {expression || gt("Always")}
        </span>
        <ChevronDownIcon className="size-3.5 shrink-0 opacity-0 transition-opacity group-focus-within/row:opacity-60 group-hover/row:opacity-60 pointer-coarse:opacity-60" />
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6}>
        <WhenExpressionBuilder
          value={value}
          variables={variables}
          onChange={onChange}
          onValidityChange={onValidityChange}
        />
      </PopoverContent>
    </Popover>
  );
}

function KeybindingRowMenu({
  row,
  isSaving,
  onReset,
  onUnassign,
  onRemove,
}: {
  row: KeybindingRow;
  isSaving: boolean;
  onReset: (row: KeybindingRow) => void;
  onUnassign: (row: KeybindingRow) => void;
  onRemove: (row: KeybindingRow) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const canReset = row.source === "Custom" && row.defaultKey !== null;
  const canUnassign = row.source === "Default";
  // Reset to default is the way back; removing would drop the default for good.
  const canRemove = row.source !== "Default" && !row.isUnassigned;

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-sm"
            disabled={isSaving}
            aria-label={gt("Actions for {command}", { command: commandLabel(row.command, m) })}
          />
        }
      >
        <EllipsisIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end">
        {canReset ? (
          <MenuItem disabled={isSaving} onClick={() => onReset(row)}>
            <T>Reset to default</T>
          </MenuItem>
        ) : null}
        {canUnassign ? (
          <MenuItem variant="destructive" disabled={isSaving} onClick={() => onUnassign(row)}>
            {gt("Unassign", { $context: "verb, removes the key from a keyboard shortcut" })}
          </MenuItem>
        ) : null}
        {canRemove ? (
          <MenuItem variant="destructive" disabled={isSaving} onClick={() => onRemove(row)}>
            {gt("Remove", { $context: "verb, removes a keybinding" })}
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

function KeybindingSourceBadge({ source }: { source: KeybindingRow["source"] }) {
  const gt = useGT();
  if (source === "Default") return null;
  return (
    <Badge variant="secondary" size="sm">
      {source === "Custom"
        ? gt("Custom", { $context: "keybinding source badge" })
        : gt("Project", { $context: "keybinding source badge" })}
    </Badge>
  );
}

function KeybindingRowTitle({ row }: { row: KeybindingRow }) {
  const m = useMessages();
  return (
    <SharedTooltipTrigger
      render={<span className="flex min-w-0 items-center gap-2 text-body text-foreground" />}
      label={row.command}
    >
      <span className="truncate">{commandLabel(row.command, m)}</span>
      <KeybindingSourceBadge source={row.source} />
    </SharedTooltipTrigger>
  );
}

function KeybindingHoverRowMenu(props: {
  row: KeybindingRow;
  isSaving: boolean;
  onReset: (row: KeybindingRow) => void;
  onUnassign: (row: KeybindingRow) => void;
  onRemove: (row: KeybindingRow) => void;
}) {
  return (
    <span className="flex items-center opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
      <KeybindingRowMenu {...props} />
    </span>
  );
}

/**
 * Fixed subgrid tracks prevent column shifts while editing. Extra row actions share the tail;
 * narrow containers move Command above Keys and When and hide the header visually.
 */
const KEYBINDING_TABLE_GRID =
  "grid grid-cols-[minmax(0,1fr)_150px_140px] items-center gap-x-4 @max-lg/keybindings:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]";
const KEYBINDING_TABLE_ROW = "col-span-full grid grid-cols-subgrid items-center gap-y-1 px-4";
const KEYBINDING_TABLE_COMMAND = "min-w-0 @max-lg/keybindings:col-span-full";
const KEYBINDING_TABLE_TAIL = "flex min-w-0 items-center gap-1";

function KeybindingTableHead() {
  const gt = useGT();
  return (
    <div
      role="row"
      className={cn(
        KEYBINDING_TABLE_ROW,
        "py-2 text-meta text-dim-foreground @max-lg/keybindings:sr-only",
      )}
    >
      <span role="columnheader">
        <T context="keybindings table column">Command</T>
      </span>
      <span role="columnheader">
        <T context="keybindings table column">Keys</T>
      </span>
      <span role="columnheader">
        {gt("When", { $context: "heading for keybinding conditions" })}
      </span>
    </div>
  );
}

/** Resting rows need only two triggers; mount capture and condition editors on demand. */
function KeybindingSettingsRow(props: KeybindingRowProps & { activate: boolean }) {
  const [editing, setEditing] = useState<"shortcut" | "when" | null>(null);
  const [focused, setFocused] = useState(false);
  const gt = useGT();
  const m = useMessages();
  if (editing) return <EditableKeybindingSettingsRow {...props} initialEditor={editing} />;
  const { row, anchorId, allRows, isSaving, onReset, onUnassign, onRemove } = props;
  const active = props.activate || focused;
  const label = commandLabel(row.command, m);
  const unassignedLabel = <T context="keyboard shortcut with no key assigned">Unassigned</T>;
  const title = active ? (
    <KeybindingRowTitle row={row} />
  ) : (
    <span className="flex min-w-0 items-center gap-2 text-body text-foreground">
      <span className="truncate">{label}</span>
      <KeybindingSourceBadge source={row.source} />
    </span>
  );
  return (
    <SettingsSearchTarget
      id={anchorId}
      role="row"
      data-keybinding-row={row.id}
      onFocusCapture={() => setFocused(true)}
      className={cn(KEYBINDING_TABLE_ROW, "group/row min-h-9.5 py-1 outline-none")}
    >
      <span role="cell" tabIndex={active ? undefined : 0} className={KEYBINDING_TABLE_COMMAND}>
        {title}
      </span>
      <span role="cell" className="-ml-1.5 flex min-w-0 items-center">
        {active ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={gt("Edit shortcut for {command}: {shortcut}", {
              command: label,
              shortcut: row.isUnassigned
                ? gt("Unassigned", { $context: "keyboard shortcut with no key assigned" })
                : formatShortcutLabel(row.binding.shortcut),
            })}
            onClick={() => setEditing("shortcut")}
          >
            {row.key && !row.isUnassigned ? (
              <KeybindingPill shortcut={row.binding.shortcut} />
            ) : (
              unassignedLabel
            )}
          </Button>
        ) : row.key && !row.isUnassigned ? (
          <KeybindingPill shortcut={row.binding.shortcut} />
        ) : (
          unassignedLabel
        )}
      </span>
      <div role="presentation" className={KEYBINDING_TABLE_TAIL}>
        <span role="cell" className="-ml-1.5 flex min-w-0 flex-1 items-center">
          {row.isUnassigned ? (
            <span className="text-meta text-muted-foreground">
              <T>No keyboard shortcut assigned. Click Unassigned to set one.</T>
            </span>
          ) : active ? (
            <Button
              variant={row.when ? "ghost" : "ghost-muted"}
              size="micro"
              className="min-w-0 shrink"
              aria-label={gt("Edit when clause for {command}", { command: label })}
              onClick={() => setEditing("when")}
            >
              <span className="truncate font-mono text-meta">{row.when || gt("Always")}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-0 group-focus-within/row:opacity-60 group-hover/row:opacity-60 pointer-coarse:opacity-60" />
            </Button>
          ) : (
            <span className="truncate font-mono text-meta text-muted-foreground">
              {row.when || gt("Always")}
            </span>
          )}
        </span>
        <span role="cell" className="flex shrink-0 items-center gap-1">
          {active ? (
            <>
              <KeybindingConflictWarning
                labels={keybindingConflictLabels(
                  allRows,
                  {
                    rowId: row.id,
                    key: row.key,
                    when: row.when,
                  },
                  navigator.platform,
                  m,
                )}
              />
              <KeybindingHoverRowMenu
                row={row}
                isSaving={isSaving}
                onReset={onReset}
                onUnassign={onUnassign}
                onRemove={onRemove}
              />
            </>
          ) : null}
        </span>
      </div>
    </SettingsSearchTarget>
  );
}

function EditableKeybindingSettingsRow(
  props: KeybindingRowProps & { initialEditor: "shortcut" | "when" },
) {
  const { row, isSaving, anchorId, allRows, variables, onSave, onReset, onUnassign, onRemove } =
    props;
  const gt = useGT();
  const m = useMessages();
  const editor = useKeybindingRowEditor({
    row,
    allRows,
    onSave,
    initialRecording: props.initialEditor === "shortcut",
  });

  return (
    <SettingsSearchTarget
      id={anchorId}
      role="row"
      className={cn(KEYBINDING_TABLE_ROW, "group/row min-h-9.5 py-1 outline-none")}
    >
      <span role="cell" className={KEYBINDING_TABLE_COMMAND}>
        <KeybindingRowTitle row={row} />
      </span>
      <span role="cell" className="flex min-w-0 items-center">
        <KeybindingKeyControl row={row} editor={editor} />
      </span>
      <div role="presentation" className={KEYBINDING_TABLE_TAIL}>
        <span role="cell" className="-ml-1.5 flex min-w-0 flex-1 items-center">
          {row.isUnassigned && !editor.isDirty ? (
            <span className="text-meta text-muted-foreground">
              <T>No keyboard shortcut assigned. Click Unassigned to set one.</T>
            </span>
          ) : (
            <WhenClauseControl
              defaultOpen={props.initialEditor === "when"}
              editLabel={gt("Edit when clause for {command}", {
                command: commandLabel(row.command, m),
              })}
              expression={editor.whenDraftExpression}
              value={editor.whenDraft}
              variables={variables}
              onChange={(whenDraft) => editor.setDraft({ whenDraft })}
              onValidityChange={(isWhenDraftValid) => editor.setDraft({ isWhenDraftValid })}
            />
          )}
        </span>
        <span role="cell" className="flex shrink-0 items-center gap-1">
          <KeybindingConflictWarning labels={editor.conflictLabels} />
          {editor.isDirty ? (
            <Button
              size="xs"
              disabled={isSaving || editor.keyDraft.trim().length === 0 || !editor.isWhenDraftValid}
              onClick={editor.save}
            >
              {isSaving ? gt("Saving") : gt("Save", { $context: "verb" })}
            </Button>
          ) : null}
          <KeybindingHoverRowMenu
            row={row}
            isSaving={isSaving}
            onReset={onReset}
            onUnassign={onUnassign}
            onRemove={onRemove}
          />
        </span>
      </div>
    </SettingsSearchTarget>
  );
}

function useNewKeybindingDraft({
  isSaving,
  allRows,
  onSave,
  onCancel,
}: {
  allRows: ReadonlyArray<KeybindingRow>;
  onSave: (input: ServerUpsertKeybindingInput) => void;
  onCancel: () => void;
  isSaving: boolean;
}) {
  const m = useMessages();
  const [commandDraft, setCommandDraft] = useState<KeybindingCommand | "">("");
  const [draft, setDraft] = useReducer(keybindingRowDraftReducer, {
    keyDraft: "",
    whenDraft: undefined,
    isRecording: false,
    isWhenDraftValid: true,
  });
  const { keyDraft, whenDraft, isRecording, isWhenDraftValid } = draft;
  const whenDraftExpression = whenAstToExpression(whenDraft);
  const conflictLabels = keybindingConflictLabels(
    allRows,
    {
      rowId: "new",
      key: keyDraft,
      when: whenDraftExpression,
    },
    navigator.platform,
    m,
  );
  const commandLabelText = commandDraft ? commandLabel(commandDraft, m) : null;
  const canSave = Boolean(commandDraft) && keyDraft.trim().length > 0 && isWhenDraftValid;

  const save = () => {
    if (!commandDraft) return;
    onSave({
      command: commandDraft,
      key: keyDraft,
      ...(whenDraftExpression.trim().length > 0 ? { when: whenDraftExpression } : {}),
    });
  };

  const captureKeybinding = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Tab" && !isRecording) return;
    event.preventDefault();
    // An unhandled Escape closes the settings page.
    if (event.key === "Escape") event.stopPropagation();
    if (isBareEscape(event)) {
      if (!isSaving) onCancel();
      return;
    }
    const next = keybindingFromKeyboardEvent(event.nativeEvent, navigator.platform, {
      layoutCharacter: true,
    });
    if (!next) return;
    setDraft({ keyDraft: next, isRecording: false });
  };

  return {
    commandDraft,
    setCommandDraft,
    keyDraft,
    whenDraft,
    whenDraftExpression,
    isRecording,
    conflictLabels,
    commandLabelText,
    canSave,
    setDraft,
    save,
    captureKeybinding,
  };
}

type NewKeybindingDraft = ReturnType<typeof useNewKeybindingDraft>;

interface NewKeybindingProps {
  commandOptions: ReadonlyArray<KeybindingCommandOption>;
  allRows: ReadonlyArray<KeybindingRow>;
  variables: ReadonlyArray<WhenVariableOption>;
  isSaving: boolean;
  onSave: (input: ServerUpsertKeybindingInput) => void;
  onCancel: () => void;
}

interface CommandPickerShortcut {
  readonly id: string;
  readonly shortcut: KeybindingShortcut;
  readonly when: string;
}

function NewKeybindingCommandSelect({
  draft,
  commandOptions,
  allRows,
  className,
}: {
  draft: NewKeybindingDraft;
  commandOptions: ReadonlyArray<KeybindingCommandOption>;
  allRows: ReadonlyArray<KeybindingRow>;
  className?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const shortcutsByCommand = new Map<KeybindingCommand, Array<CommandPickerShortcut>>();
  for (const row of allRows) {
    for (const [index, shortcut] of row.previewShortcuts.entries()) {
      const label = row.previewLabels[index] ?? formatShortcutLabel(shortcut);
      const shortcuts = shortcutsByCommand.get(row.command) ?? [];
      shortcuts.push({ id: `${row.id}:${label}`, shortcut, when: row.when });
      shortcutsByCommand.set(row.command, shortcuts);
    }
  }
  return (
    <Combobox
      items={commandOptions}
      defaultOpen
      itemToStringLabel={(command) => commandLabel(command, m)}
      filter={(command, query) =>
        `${command} ${commandLabel(command, m)}`.toLowerCase().includes(query.trim().toLowerCase())
      }
      autoHighlight
      value={draft.commandDraft || null}
      onValueChange={(value) => value && draft.setCommandDraft(value)}
    >
      <ComboboxTrigger
        aria-label={gt("Command")}
        render={<SelectButton size="sm" />}
        className={className}
      >
        {draft.commandDraft ? commandLabel(draft.commandDraft, m) : gt("Command")}
      </ComboboxTrigger>
      <ComboboxPopup aria-label={gt("Command")} className="w-96">
        <ComboboxSearchInput
          autoFocus
          placeholder={gt("Search", { $context: "search field placeholder" })}
          aria-label={gt("Search", { $context: "search field placeholder" })}
        />
        <ComboboxEmpty>{gt("No results found.")}</ComboboxEmpty>
        <Tooltip<KeybindingCommand>>
          {({ payload }) => {
            const tooltipShortcuts = payload ? shortcutsByCommand.get(payload)?.slice(1) : null;
            return (
              <>
                <ComboboxList>
                  {(command: KeybindingCommandOption) => {
                    const shortcuts = shortcutsByCommand.get(command);
                    const firstShortcut = shortcuts?.[0];
                    const extraCount = shortcuts ? shortcuts.length - 1 : 0;
                    return (
                      <ComboboxItem key={command} value={command}>
                        <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
                          <span className="min-w-0 truncate">{commandLabel(command, m)}</span>
                          {firstShortcut ? (
                            <span className="flex shrink-0 items-center gap-1.5">
                              <KeybindingPill
                                shortcut={firstShortcut.shortcut}
                                title={firstShortcut.when || undefined}
                              />
                              {extraCount > 0 ? (
                                <TooltipTrigger
                                  payload={command}
                                  render={<Badge variant="secondary" />}
                                >
                                  +{extraCount}
                                </TooltipTrigger>
                              ) : null}
                            </span>
                          ) : null}
                        </div>
                      </ComboboxItem>
                    );
                  }}
                </ComboboxList>
                <TooltipPopup side="top">
                  {tooltipShortcuts && tooltipShortcuts.length > 0 ? (
                    <div className="flex flex-col gap-1">
                      {tooltipShortcuts.map((entry) => (
                        <div key={entry.id} className="flex items-center justify-between gap-2">
                          <KeybindingPill shortcut={entry.shortcut} />
                          {entry.when ? (
                            <span className="font-mono text-caption text-muted-foreground">
                              {entry.when}
                            </span>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </TooltipPopup>
              </>
            );
          }}
        </Tooltip>
      </ComboboxPopup>
    </Combobox>
  );
}

function NewKeybindingKeyInput({
  draft,
  autoFocus = false,
  className,
}: {
  draft: NewKeybindingDraft;
  autoFocus?: boolean;
  className?: string | undefined;
}) {
  const gt = useGT();
  return (
    <Input
      data-keybinding-capture=""
      autoFocus={autoFocus}
      aria-label={
        draft.commandLabelText === null
          ? gt("Keybinding for new keybinding")
          : gt("Keybinding for {command}", { command: draft.commandLabelText })
      }
      value={draft.isRecording ? "" : draft.keyDraft}
      placeholder={draft.isRecording ? gt("Press shortcut") : gt("Unassigned")}
      size="sm"
      font="mono"
      className={className}
      onFocus={() => draft.setDraft({ isRecording: true })}
      onBlur={() => draft.setDraft({ isRecording: false })}
      onChange={(event) => draft.setDraft({ keyDraft: event.currentTarget.value })}
      onKeyDown={draft.captureKeybinding}
    />
  );
}

function NewKeybindingWhen({
  draft,
  variables,
}: {
  draft: NewKeybindingDraft;
  variables: ReadonlyArray<WhenVariableOption>;
}) {
  const gt = useGT();
  return (
    <WhenClauseControl
      editLabel={
        draft.commandLabelText === null
          ? gt("Edit when clause for new keybinding")
          : gt("Edit when clause for {command}", { command: draft.commandLabelText })
      }
      expression={draft.whenDraftExpression}
      value={draft.whenDraft}
      variables={variables}
      onChange={(whenDraft) => draft.setDraft({ whenDraft })}
      onValidityChange={(isWhenDraftValid) => draft.setDraft({ isWhenDraftValid })}
    />
  );
}

function NewKeybindingCancelIcon({
  isSaving,
  onCancel,
}: {
  isSaving: boolean;
  onCancel: () => void;
}) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-sm"
          disabled={isSaving}
          aria-label={gt("Cancel new keybinding")}
          onClick={onCancel}
        />
      }
      label={
        <>
          <T>Cancel</T>
        </>
      }
    >
      <XIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

/** Add-binding form shaped like the table rows below it. */
function NewKeybindingSettingsRow(props: NewKeybindingProps) {
  const { commandOptions, allRows, variables, isSaving, onSave, onCancel } = props;
  const draft = useNewKeybindingDraft({ allRows, onSave, onCancel, isSaving });
  const gt = useGT();

  return (
    <div
      role="row"
      className={cn(KEYBINDING_TABLE_ROW, "group/row py-2 surface-selected-soft")}
      // Escape cancels the row before the page's Escape leaves Settings. Its
      // controls keep their own Escape (closing a picker, clearing the key).
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || isSaving) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <span role="cell" className={KEYBINDING_TABLE_COMMAND}>
        <NewKeybindingCommandSelect
          draft={draft}
          commandOptions={commandOptions}
          allRows={allRows}
          className="w-full"
        />
      </span>
      <span role="cell" className="min-w-0">
        <NewKeybindingKeyInput draft={draft} />
      </span>
      <div role="presentation" className={cn(KEYBINDING_TABLE_TAIL, "flex-wrap")}>
        <span role="cell" className="-ml-1.5 flex min-w-20 flex-1 items-center">
          <NewKeybindingWhen draft={draft} variables={variables} />
        </span>
        <span role="cell" className="flex shrink-0 items-center gap-1">
          <KeybindingConflictWarning labels={draft.conflictLabels} />
          <Button size="xs" disabled={isSaving || !draft.canSave} onClick={draft.save}>
            {isSaving ? gt("Saving") : gt("Save", { $context: "verb" })}
          </Button>
          <NewKeybindingCancelIcon isSaving={isSaving} onCancel={onCancel} />
        </span>
      </div>
    </div>
  );
}

interface KeybindingsListProps extends KeybindingRowActions {
  rows: ReadonlyArray<KeybindingRow>;
  commandOptions: ReadonlyArray<KeybindingCommandOption>;
  savingCommand: KeybindingCommand | null;
  isAddingBinding: boolean;
  onSaveAdd: (input: ServerUpsertKeybindingInput) => void;
  onCancelAdd: () => void;
  query: string;
  onClearQuery: () => void;
}

/** Mount controls as rows approach the viewport, retaining visited editors and all searchable text. */
function useActiveKeybindingRows(rows: ReadonlyArray<KeybindingRow>) {
  const tableRef = useRef<HTMLDivElement>(null);
  const [activeRows, setActiveRows] = useState<ReadonlySet<string>>(() => new Set());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe browser visibility to defer offscreen controls; rows stay mounted after activation so edits and focus survive scrolling.
  useEffect(() => {
    const table = tableRef.current;
    if (!table) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const ids = entries
          .filter((entry) => entry.isIntersecting)
          .flatMap((entry) => {
            observer.unobserve(entry.target);
            return (entry.target as HTMLElement).dataset.keybindingRow ?? [];
          });
        if (ids.length) setActiveRows((previous) => new Set([...previous, ...ids]));
      },
      { root: table.closest("[data-settings-page-scroll]"), rootMargin: "400px" },
    );
    const rowIds = new Set(rows.map((row) => row.id));
    for (const row of table.querySelectorAll<HTMLElement>("[data-keybinding-row]")) {
      if (rowIds.has(row.dataset.keybindingRow ?? "")) observer.observe(row);
    }
    return () => observer.disconnect();
  }, [rows]);
  return { tableRef, activeRows };
}

function KeybindingsListSkeleton() {
  return (
    <div aria-hidden className="space-y-3 p-4">
      <Skeleton shape="pill" className="h-3 w-24" />
      <Skeleton shape="card" className="h-96" />
    </div>
  );
}

/** The add-binding row, one settings row per binding, and the empty state. */
function KeybindingsList(props: KeybindingsListProps) {
  const {
    rows,
    commandOptions,
    savingCommand,
    isAddingBinding,
    onSaveAdd,
    onCancelAdd,
    query,
    onClearQuery,
    ...rowActions
  } = props;
  const newProps: NewKeybindingProps = {
    commandOptions,
    allRows: rowActions.allRows,
    variables: rowActions.variables,
    isSaving: savingCommand !== null,
    onSave: onSaveAdd,
    onCancel: onCancelAdd,
  };
  const anchorIds = keybindingAnchorIds(rows);
  const targetId = useSettingsSearchTargetId();
  const { tableRef, activeRows } = useActiveKeybindingRows(rows);
  const gt = useGT();
  return (
    <div
      ref={tableRef}
      role="table"
      aria-label={gt("Shortcuts", { $context: "keyboard shortcuts section title" })}
      className={cn(
        KEYBINDING_TABLE_GRID,
        "*:not-first:border-t *:not-first:border-divider dark:*:not-first:border-divider/60",
      )}
    >
      <KeybindingTableHead />
      {isAddingBinding ? <NewKeybindingSettingsRow {...newProps} /> : null}
      {rows.map((row, index) => (
        <KeybindingSettingsRow
          key={row.id}
          row={row}
          activate={index < 16 || activeRows.has(row.id) || anchorIds.get(row.id) === targetId}
          anchorId={anchorIds.get(row.id)}
          isSaving={savingCommand === row.command}
          {...rowActions}
        />
      ))}
      {rows.length === 0 && !isAddingBinding ? (
        <div className="col-span-full">
          <SettingsNoMatches onClear={onClearQuery}>
            <T>
              No keybindings match “<Var>{query.trim()}</Var>”.
            </T>
          </SettingsNoMatches>
        </div>
      ) : null}
    </div>
  );
}

const BROWSER_KEYBINDING_WARNING = msg(
  "Some shortcuts may be claimed by the browser before T3 Code sees them. Use the desktop app for better keybinding support.",
);

function keybindingAnchorIds(rows: ReturnType<typeof buildKeybindingRows>) {
  const ids = new Map<string, string>();
  const seen = new Set<KeybindingCommand>();
  for (const row of rows) {
    if (seen.has(row.command)) continue;
    seen.add(row.command);
    ids.set(row.id, keybindingSearchAnchorId(row.command));
  }
  return ids;
}

// Cache rows in a separate hook so the compiler does not rebuild them per search keystroke.
function useKeybindingCatalog() {
  const sendShortcut = useClientSettings((settings) => settings.sendShortcut);
  const serverKeybindings = useSettingsScope().environment?.serverConfig?.keybindings;
  const scrollingWorkspaces = useScrollingWorkspacesEnabled();
  const merged = mergeWithDefaultKeybindings(serverKeybindings ?? []);
  const m = useMessages();
  // Shortcuts that only drive scrolling workspaces stay hidden until the Labs toggle is on.
  const listed = (command: KeybindingCommand) =>
    scrollingWorkspaces || !isScrollingWorkspaceCommand(command);
  return {
    commandOptions: buildKeybindingCommandOptions(merged, m).filter(listed),
    allRows: buildKeybindingRows(merged, navigator.platform, sendShortcut, m).filter((row) =>
      listed(row.command),
    ),
  };
}

export function KeybindingsSettingsPanel() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const { environment: primaryEnvironment, connectedEnvironments } = useSettingsScope();
  const canOpenKeybindingsFile = useEnvironmentScope(
    primaryEnvironment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const writableIds = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  const canWriteSettings =
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((target) => writableIds.has(target.environmentId));
  const keybindingsConfigPath = primaryEnvironment?.serverConfig?.keybindingsConfigPath ?? null;
  const availableEditors = primaryEnvironment?.serverConfig?.availableEditors ?? [];
  const upsertKeybinding = useAtomCommand(serverEnvironment.upsertKeybinding, {
    reportFailure: false,
  });
  const removeKeybindingMutation = useAtomCommand(serverEnvironment.removeKeybinding, {
    reportFailure: false,
  });
  const openInPreferredEditor = useOpenInPreferredEditor(
    primaryEnvironment?.environmentId ?? null,
    availableEditors,
  );
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [savingCommand, setSavingCommand] = useState<KeybindingCommand | null>(null);
  const [isAddingBinding, setIsAddingBinding] = useState(false);
  const searchTargetId = useLayoutPageLocation().hash.replace(/^#/, "");
  const [handledSearchTargetId, setHandledSearchTargetId] = useState(searchTargetId);

  if (searchTargetId !== handledSearchTargetId) {
    setHandledSearchTargetId(searchTargetId);
    if (searchTargetId.startsWith("keybinding-")) setQuery("");
  }
  const whenVariables = buildWhenVariableOptions();
  const { commandOptions, allRows } = useKeybindingCatalog();
  const rows = filterKeybindingRows(allRows, query, m);
  // Building every row takes a long frame, so the page opens at once and the list fills in
  // without blocking input. A search the user types renders the same way.
  const shownRows = useDeferredValue(rows, null);

  const openKeybindingsFile = () => {
    if (
      !keybindingsConfigPath ||
      !primaryEnvironment ||
      !readEnvironmentScope(primaryEnvironment.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    void (async () => {
      const result = await openInPreferredEditor(keybindingsConfigPath);
      if (result._tag === "Success" || isAtomCommandInterrupted(result)) {
        return;
      }
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        title: gt("Unable to open keybindings file"),
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
            : gt("The keybindings file was not opened."),
        type: "error",
      });
    })();
  };

  const addButtonRef = useRef<HTMLButtonElement>(null);
  // Only the new keybinding row's own save closes it; saving another row keeps its draft.
  const saveKeybinding = (input: ServerUpsertKeybindingInput, closesNewRow = false) => {
    if (
      !primaryEnvironment ||
      !connectedEnvironments.every((target) =>
        readEnvironmentScope(target.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    setSavingCommand(input.command);
    const payload: ServerUpsertKeybindingInput = {
      command: input.command,
      key: input.key.trim(),
      ...(input.when?.trim() ? { when: input.when.trim() } : {}),
      ...(input.replace ? { replace: input.replace } : {}),
    };
    void (async () => {
      const results = await Promise.all(
        connectedEnvironments.map((target) =>
          upsertKeybinding({ environmentId: target.environmentId, input: payload }),
        ),
      );
      setSavingCommand(null);
      const failed = results.find((result) => result._tag === "Failure");
      if (!failed) {
        if (closesNewRow) flushSync(() => setIsAddingBinding(false));
        // The saved row may disappear with focus inside it.
        if (document.activeElement === document.body) addButtonRef.current?.focus();
        return;
      }
      if (!isAtomCommandInterrupted(failed)) {
        const error = squashAtomCommandFailure(failed);
        toastManager.add({
          title: gt("Unable to save keybinding"),
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
              : gt("The keybinding was not saved."),
          type: "error",
        });
      }
    })();
  };

  const removeKeybinding = (row: KeybindingRow) => {
    if (
      !primaryEnvironment ||
      !connectedEnvironments.every((target) =>
        readEnvironmentScope(target.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    setSavingCommand(row.command);
    void (async () => {
      const results = await Promise.all(
        connectedEnvironments.map((target) =>
          removeKeybindingMutation({
            environmentId: target.environmentId,
            input: rowKeybindingTarget(row),
          }),
        ),
      );
      setSavingCommand(null);
      const result = results.find((entry) => entry._tag === "Failure") ?? results[0];
      if (result?._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          title: gt("Unable to remove keybinding"),
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, resolveMessage) ?? error.message)
              : gt("The keybinding was not removed."),
          type: "error",
        });
      }
    })();
  };

  const unassignKeybinding = (row: KeybindingRow) => {
    if (row.source !== "Default") return;
    saveKeybinding({
      command: row.command,
      key: row.key,
      when: "false",
      replace: rowKeybindingTarget(row),
    });
  };

  const resetKeybinding = (row: KeybindingRow) => {
    if (!row.defaultKey) return;
    saveKeybinding({
      command: row.command,
      key: row.defaultKey,
      when: row.defaultWhen.trim().length > 0 ? row.defaultWhen : undefined,
      replace: {
        command: row.command,
        key: row.key,
        ...(row.when.trim().length > 0 ? { when: row.when } : {}),
      },
    });
  };

  // The focused row goes away, so focus returns to the re-enabled "Add keybinding".
  const cancelAdd = () => {
    flushSync(() => setIsAddingBinding(false));
    addButtonRef.current?.focus();
  };

  const listProps: KeybindingsListProps = {
    rows,
    allRows,
    commandOptions,
    variables: whenVariables,
    savingCommand,
    isAddingBinding,
    onSaveAdd: (input) => saveKeybinding(input, true),
    onCancelAdd: cancelAdd,
    query,
    onClearQuery: () => setQuery(""),
    onSave: saveKeybinding,
    onReset: resetKeybinding,
    onUnassign: unassignKeybinding,
    onRemove: removeKeybinding,
  };

  return (
    <SettingsPageContainer>
      <SettingsToolbar>
        <SettingsSearchField
          value={query}
          onChange={setQuery}
          placeholder={gt("Search keybindings")}
          inputRef={searchInputRef}
        />
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={!keybindingsConfigPath || !canOpenKeybindingsFile}
          onClick={openKeybindingsFile}
          aria-label={gt("Open keybindings.json")}
        >
          <FileJsonIcon />
          <T>Open keybindings.json</T>
        </Button>
        <Button
          type="button"
          ref={addButtonRef}
          size="standard"
          disabled={isAddingBinding || !canWriteSettings}
          onClick={() => setIsAddingBinding(true)}
        >
          <PlusIcon />
          <T>Add keybinding</T>
        </Button>
      </SettingsToolbar>
      <SettingsSection
        {...searchableSetting("keybindings")}
        title={gt("Shortcuts", { $context: "keyboard shortcuts section title" })}
        warning={isElectron ? undefined : m(BROWSER_KEYBINDING_WARNING)}
      >
        {!canWriteSettings ? (
          <p className="px-4 py-3 text-meta text-muted-foreground">
            {connectedEnvironments.length === 0
              ? gt("Connect an environment to change keybindings.")
              : gt("This connection can view keybindings but cannot change them.")}
          </p>
        ) : null}
        <div inert={!canWriteSettings} className="@container/keybindings">
          {shownRows === null ? (
            <KeybindingsListSkeleton />
          ) : (
            <KeybindingsList {...listProps} rows={shownRows} />
          )}
        </div>
      </SettingsSection>
    </SettingsPageContainer>
  );
}
