import { defaultRegionKey, useRegionShortcut } from "../files/regionShortcut";
import { shortcutConflictKey } from "../../keybindings";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentsWithScope, readEnvironmentScope } from "../../state/session";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  MinusIcon,
  MoreVertical,
  PlusIcon,
  SearchIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useLocation } from "@tanstack/react-router";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  useDeferredValue,
  useId,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type {
  KeybindingCommand,
  KeybindingShortcut,
  KeybindingWhenNode,
} from "@t3tools/contracts/keybindings";
import type {
  ServerRemoveKeybindingInput,
  ServerUpsertKeybindingInput,
} from "@t3tools/contracts/server";
import { mergeWithDefaultKeybindings, parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import {
  omitUnsetWhenConditions,
  unsetWhenCondition,
} from "@t3tools/client-runtime/keybinding-when";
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
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd, KbdGroup } from "../ui/kbd";
import { Label } from "../ui/label";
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
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Toggle } from "../ui/toggle";
import { toastManager } from "../ui/toast";
import {
  buildKeybindingRows,
  filterKeybindingRows,
  foldJumpRows,
  KEYBINDING_SOURCE_LABELS,
  buildKeybindingCommandOptions,
  buildWhenVariableOptions,
  commandLabel,
  commandMatchesQuery,
  DEFAULT_WHEN_VARIABLE,
  isForOtherPlatform,
  isKnownWhenVariable,
  keybindingConflictLabels,
  keybindingFromKeyboardEvent,
  keybindingGroupId,
  keybindingRowPassesFilter,
  parseWhenExpressionDraft,
  groupKeybindingRows,
  type KeybindingCommandOption,
  type KeybindingFilter,
  type KeybindingGroup,
  type KeybindingRow,
  type WhenVariableOption,
  unknownWhenVariables,
  whenAstToExpression,
  whenInWords,
  whenNodeRemoveLabel,
  whenVariableInWords,
} from "./KeybindingsSettings.logic";
import { FieldProblem } from "./SettingsItemRow";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
  useSettingsSearchTarget,
} from "./settingsLayout";
import { SettingsEmpty } from "./SettingsEmpty";
import { SettingsNote } from "./SettingsNote";
import { keybindingSearchAnchorId, useSearchableSetting } from "./settingsSearch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useAtomCommand } from "../../state/use-atom-command";

function KeybindingPill({ shortcut }: { shortcut: KeybindingShortcut }) {
  const parts = formatShortcutKeyParts(shortcut);
  return (
    <KbdGroup spaced dir="ltr">
      {parts.map((part, index) => (
        <Kbd variant="keycap" key={index === parts.length - 1 ? "key" : part}>
          {part}
        </Kbd>
      ))}
    </KbdGroup>
  );
}

function KeybindingsSearchInput({
  query,
  onChange,
}: {
  query: string;
  onChange: (next: string) => void;
}) {
  const gt = useGT();
  return (
    <InputGroup className="min-w-56 flex-1">
      <InputGroupAddon>
        <SearchIcon aria-hidden className="size-3.5" />
      </InputGroupAddon>
      {/* Native search inputs clear on Escape even during IME composition. */}
      <InputGroupInput
        type="text"
        role="searchbox"
        enterKeyHint="search"
        value={query}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (!isBareEscape(event) || event.nativeEvent.isComposing || event.keyCode === 229)
            return;
          event.preventDefault();
          if (query.length > 0 || event.repeat) {
            event.stopPropagation();
            onChange("");
          } else event.currentTarget.blur();
        }}
        placeholder={gt`Search by name or keys`}
        aria-label={gt`Search keybindings`}
        size="sm"
      />
    </InputGroup>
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
            "inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-warning outline-none transition-colors hover:bg-warning/10 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-warning/25",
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
      ? gt`Unknown condition: ${{ condition: identifiers[0] }}`
      : gt`Unknown conditions: ${{ conditions: identifiers.join(", ") }}`;

  return (
    <WarningTooltipIcon label={label} focusable={focusable} className="size-4.5">
      <T>
        T3 Code does not recognize this condition yet. It can still be saved, but it may not match
        unless the runtime provides it.
      </T>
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
  const m = useMessages();
  const options = value === "" || variables.includes(value) ? variables : [value, ...variables];

  return (
    <Select value={value || null} onValueChange={(nextValue) => nextValue && onChange(nextValue)}>
      <SelectTrigger size="compact" className="min-w-0 flex-1">
        <SelectValue placeholder={gt`Condition`}>
          {value ? whenVariableInWords(value, m) : null}
        </SelectValue>
        {unknownIdentifiers && unknownIdentifiers.length > 0 ? (
          <UnknownWhenVariableWarning identifiers={unknownIdentifiers} focusable={false} />
        ) : null}
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} matchTriggerWidth={false} className="max-h-72">
        {options.map((option) => (
          <SelectItem key={option} value={option} className="w-full">
            <span className="truncate">{whenVariableInWords(option, m)}</span>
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
    const unknownIdentifiers =
      condition.identifier === "" || isKnownWhenVariable(condition.identifier)
        ? []
        : [condition.identifier];

    return (
      <div className="flex items-center gap-2 rounded-md border border-border/60 p-2">
        <Toggle
          pressed={condition.negated}
          onPressedChange={(pressed) => onChange(setConditionNegated(node, pressed))}
          aria-label={
            condition.identifier
              ? gt`Negate ${{ condition: condition.identifier }}`
              : gt`Negate condition`
          }
          variant="outline"
          size="compact"
          className="min-w-10"
        >
          {gt({ context: "logical negation toggle" })`Not`}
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
      <div className="space-y-2 rounded-lg border border-border/60 p-2">
        <div className="flex items-center gap-2">
          <Toggle
            pressed
            onPressedChange={(pressed) => onChange(pressed ? node : node.node)}
            aria-label={gt`Negate group`}
            variant="outline"
            size="compact"
            className="min-w-10"
          >
            {gt({ context: "logical negation toggle" })`Not`}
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
    const nextNode = buildWhenExpressionGroup([...children, unsetWhenCondition()], operator);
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
    <div className="space-y-2 rounded-lg border border-border/60 p-2">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={operator} onValueChange={(value) => setOperator(value as BooleanOperator)}>
          <SelectTrigger size="compact" className="w-24">
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false} matchTriggerWidth={false}>
            <SelectItem value="and">
              {gt({ context: "logical operator in a when clause" })`and`}
            </SelectItem>
            <SelectItem value="or">
              {gt({ context: "logical operator in a when clause" })`or`}
            </SelectItem>
          </SelectContent>
        </Select>
        <Button type="button" variant="outline" size="compact" onClick={addCondition}>
          <PlusIcon className="size-3.5" />
          {gt({ context: "button, adds a when-clause condition" })`Condition`}
        </Button>
        <Button type="button" variant="outline" size="compact" onClick={addGroup}>
          <PlusIcon className="size-3.5" />
          {gt({ context: "button, adds a group of when-clause conditions" })`Group`}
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
  onSave,
  onClose,
}: {
  value: KeybindingWhenNode | undefined;
  variables: ReadonlyArray<WhenVariableOption>;
  onSave: (value: KeybindingWhenNode | undefined) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const expressionId = useId();
  const [draft, setDraft] = useState(value);
  const [expressionDraft, setExpressionDraft] = useState(() => whenAstToExpression(value));
  const parseResult = parseWhenExpressionDraft(expressionDraft, m);
  const parseError = parseResult.ok ? null : parseResult.message;
  const unknownIdentifiers = parseResult.ok ? unknownWhenVariables(parseResult.value) : [];

  const updateExpressionDraft = (nextExpression: string) => {
    setExpressionDraft(nextExpression);
    const nextResult = parseWhenExpressionDraft(nextExpression, m);
    if (nextResult.ok) setDraft(nextResult.value);
  };
  const updateDraft = (next: KeybindingWhenNode | undefined) => {
    setExpressionDraft(whenAstToExpression(omitUnsetWhenConditions(next)));
    setDraft(next);
  };
  const add = (node: KeybindingWhenNode) =>
    updateDraft(draft ? { type: "and", left: draft, right: node } : node);

  return (
    <div className="w-[min(32rem,calc(100vw-2rem))] space-y-4">
      <div className="space-y-1">
        <h2 className="text-sm font-medium text-foreground">
          <T>When it works</T>
        </h2>
        <p aria-live="polite" className="min-h-4 text-xs text-muted-foreground">
          {parseError === null ? whenInWords(omitUnsetWhenConditions(draft), m) : null}
        </p>
      </div>

      <div className="space-y-2">
        <div inert={parseError !== null} className={cn(parseError !== null && "opacity-50")}>
          {draft ? (
            <WhenExpressionNodeEditor
              node={draft}
              variables={variables}
              onChange={updateDraft}
              onRemove={() => updateDraft(undefined)}
            />
          ) : null}
        </div>
        {/* A group brings its own buttons. */}
        {draft?.type === "and" || draft?.type === "or" ? null : (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="compact"
              disabled={parseError !== null}
              onClick={() => add(unsetWhenCondition())}
            >
              <PlusIcon className="size-3.5" />
              {gt({ context: "button, adds a when-clause condition" })`Condition`}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="compact"
              disabled={parseError !== null}
              onClick={() => add(defaultWhenGroup("or"))}
            >
              <PlusIcon className="size-3.5" />
              {gt({ context: "button, adds a group of when-clause conditions" })`Group`}
            </Button>
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <label htmlFor={expressionId} className="text-xs text-muted-foreground">
          <T>As an expression</T>
        </label>
        <InputGroup>
          <InputGroupInput
            id={expressionId}
            value={expressionDraft}
            onChange={(event) => updateExpressionDraft(event.currentTarget.value)}
            placeholder={gt`Empty works anywhere`}
            aria-invalid={parseError !== null}
            aria-label={gt`When expression`}
            size="sm"
            font="mono"
          />
          {unknownIdentifiers.length > 0 ? (
            <InputGroupAddon align="inline-end">
              <UnknownWhenVariableWarning identifiers={unknownIdentifiers} />
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        <FieldProblem>{parseError}</FieldProblem>
      </div>

      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={parseError !== null}
          onClick={() => {
            onSave(omitUnsetWhenConditions(draft));
            onClose();
          }}
        >
          {gt({ context: "verb" })`Save`}
        </Button>
      </div>
    </div>
  );
}

/** Says where a shortcut works. Opens the editor, which also shows the raw expression. */
function WhenClauseControl({
  editLabel,
  value,
  variables,
  onSave,
  variant = "inline",
  readOnly = false,
}: {
  readOnly?: boolean;
  /** `field` always looks editable, for a form. */
  variant?: "inline" | "field";
  editLabel: string;
  value: KeybindingWhenNode | undefined;
  variables: ReadonlyArray<WhenVariableOption>;
  onSave: (value: KeybindingWhenNode | undefined) => void;
}) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  // A reopened editor starts from the saved condition, even while the last one is still closing.
  const [session, setSession] = useState(0);
  const words = whenInWords(value, m);
  if (readOnly) return <span className="text-xs text-muted-foreground">{words}</span>;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setSession((current) => current + 1);
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          variant === "field" ? (
            <SelectButton size="sm" />
          ) : (
            <button
              type="button"
              className="group/when -mx-1.5 inline-flex min-h-6 min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-md px-1.5 text-start text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:text-foreground"
            />
          )
        }
        className={variant === "field" ? "w-full" : undefined}
        aria-label={editLabel}
      >
        <span
          className={
            variant === "field" ? "truncate" : "min-w-0 @min-[42rem]/shortcut-row:truncate"
          }
        >
          {words}
        </span>
        {variant === "inline" ? (
          <ChevronDownIcon
            aria-hidden
            className="size-3 shrink-0 opacity-0 transition-opacity group-hover/when:opacity-100 group-focus-visible/when:opacity-100 group-data-popup-open/when:opacity-100"
          />
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6}>
        <WhenExpressionBuilder
          key={session}
          value={value}
          variables={variables}
          onSave={onSave}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

// Esc with a modifier is not a cancel.
function isBareEscape(event: KeyboardEvent<HTMLInputElement>) {
  return (
    event.key === "Escape" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
  );
}

function heldModifierLabel(event: KeyboardEvent<HTMLInputElement>): string {
  const parts = formatShortcutKeyParts({
    key: "",
    modKey: false,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
  }).filter(Boolean);
  return parts.length === 0 ? "" : `${parts.join(" ")} …`;
}

function ShortcutKeys({ shortcut }: { shortcut: KeybindingShortcut | null }) {
  return shortcut === null ? (
    <span className="text-xs text-muted-foreground">
      <T context="keyboard shortcut with no key assigned">Unassigned</T>
    </span>
  ) : (
    <KeybindingPill shortcut={shortcut} />
  );
}

/** Null shows the keys, an empty string listens, and a key waits for Save. */
type RecordedKey = string | null;

/**
 * The keys of a shortcut. A click turns them into a field of the same size that listens: Esc leaves
 * it as it was, as do the keys it already has, and other keys stay until they are saved or
 * cancelled.
 */
function ShortcutField({
  recorded,
  shortcut,
  editLabel,
  fieldLabel,
  onRecordedChange,
  onSubmit,
}: {
  recorded: RecordedKey;
  shortcut: KeybindingShortcut | null;
  editLabel: string;
  fieldLabel: string;
  onRecordedChange: (next: RecordedKey) => void;
  onSubmit: () => void;
}) {
  const gt = useGT();
  const pillRef = useRef<HTMLButtonElement>(null);
  const [held, setHeld] = useState("");
  const listening = recorded === "";
  const recordedShortcut = recorded ? parseKeybindingShortcut(recorded) : null;

  if (recorded === null) {
    return (
      <button
        ref={pillRef}
        type="button"
        onClick={() => onRecordedChange("")}
        aria-label={editLabel}
        className="inline-flex h-7 cursor-pointer items-center rounded-md px-1 outline-none transition-colors hover:bg-foreground/[0.05] active:translate-y-px focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ShortcutKeys shortcut={shortcut} />
      </button>
    );
  }

  const cancel = (field: HTMLInputElement) => {
    setHeld("");
    flushSync(() => onRecordedChange(null));
    // The pill replaces the field, and focus would otherwise drop to the page.
    if (pillRef.current) pillRef.current.focus();
    else field.blur();
  };

  return (
    <div
      data-keybinding-capture=""
      className="relative flex min-h-7 min-w-0 flex-1 items-center justify-end px-1"
    >
      <input
        className="peer absolute inset-0 size-full cursor-pointer opacity-0"
        autoFocus
        readOnly
        aria-label={fieldLabel}
        value={listening ? held : recordedShortcut ? formatShortcutLabel(recordedShortcut) : ""}
        onBlur={() => {
          setHeld("");
          if (listening) onRecordedChange(null);
        }}
        onKeyUp={(event) => setHeld(heldModifierLabel(event))}
        onKeyDown={(event) => {
          if (event.key === "Tab" && !listening) return;
          event.preventDefault();
          event.stopPropagation();
          if (isBareEscape(event)) {
            cancel(event.currentTarget);
            return;
          }
          if (event.repeat) return;
          if (!listening && event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
            onSubmit();
            return;
          }
          const next = keybindingFromKeyboardEvent(event.nativeEvent, navigator.platform, {
            layoutCharacter: true,
          });
          if (next === null) {
            if (listening) setHeld(heldModifierLabel(event));
            return;
          }
          const pressed = parseKeybindingShortcut(next);
          if (
            shortcut !== null &&
            pressed !== null &&
            shortcutConflictKey(pressed) === shortcutConflictKey(shortcut)
          ) {
            cancel(event.currentTarget);
            return;
          }
          setHeld("");
          onRecordedChange(next);
        }}
      />
      {recordedShortcut ? (
        <span
          aria-hidden
          className="pointer-events-none inline-flex peer-focus-visible:[&_kbd[data-slot=kbd]]:border-foreground/50"
        >
          <KeybindingPill shortcut={recordedShortcut} />
        </span>
      ) : (
        <span
          aria-hidden
          className="pointer-events-none flex w-full items-center justify-between gap-1 rounded-md border border-dashed border-foreground/30 px-2 py-1 text-xs text-muted-foreground"
        >
          <span>{held || gt`Press the keys`}</span>
          <Kbd variant="outline">Esc</Kbd>
        </span>
      )}
    </div>
  );
}

function ShortcutProblem({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="flex items-start gap-1.5 pb-1 text-xs text-muted-foreground">
      <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0 text-warning" />
      {children}
    </p>
  );
}

function ConflictText({ labels }: { labels: ReadonlyArray<string> }) {
  const gt = useGT();
  return (
    <span>
      {labels.length > 3
        ? gt`Also used by ${{ commands: labels.slice(0, 3).join(", ") }} and more. The newest one wins.`
        : gt`Also used by ${{ commands: labels.join(", ") }}. The newest one wins.`}
    </span>
  );
}

/** One line of the list: what it does, where it works, and its keys. */
function ShortcutRow({
  anchorId,
  name,
  nameTooltip,
  badge,
  when,
  shortcut,
  editLabel,
  fieldLabel,
  menuLabel,
  menu,
  isSaving,
  renderProblem,
  blocks = false,
  readOnly = false,
  onSave,
}: {
  readOnly?: boolean;
  anchorId?: string | undefined;
  name: string;
  nameTooltip?: string;
  badge?: ReactNode;
  when: ReactNode;
  shortcut: KeybindingShortcut | null;
  editLabel: string;
  fieldLabel: string;
  menuLabel: string;
  menu: ReactNode;
  isSaving: boolean;
  /** What to know about these keys, or about the saved ones for null. */
  renderProblem: (recorded: string | null) => ReactNode;
  /** Keys with a problem cannot be saved. */
  blocks?: boolean;
  onSave: (key: string) => void;
}) {
  const gt = useGT();
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(anchorId);
  const [recorded, setRecorded] = useState<RecordedKey>(null);
  const problem = renderProblem(recorded || null);
  const canSave = Boolean(recorded) && !isSaving && !(blocks && problem);
  const save = () => {
    if (recorded && canSave) onSave(recorded);
  };
  return (
    <div
      id={anchorId}
      ref={targetRef}
      tabIndex={-1}
      data-slot="settings-row"
      className="@container/shortcut-row rounded-sm py-1.5 outline-none"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 @min-[42rem]/shortcut-row:grid-cols-[minmax(0,1fr)_17rem_auto]">
        <div className="flex min-h-8 min-w-0 items-center gap-2">
          <h3 className="min-w-0 text-sm font-medium text-foreground">
            {nameTooltip ? (
              <SharedTooltipTrigger render={<span />} label={nameTooltip}>
                {name}
              </SharedTooltipTrigger>
            ) : (
              name
            )}
          </h3>
          {badge}
        </div>
        <div className="col-span-2 col-start-1 row-start-2 flex min-w-0 items-center @min-[42rem]/shortcut-row:col-span-1 @min-[42rem]/shortcut-row:col-start-2 @min-[42rem]/shortcut-row:row-start-1">
          {recorded ? (
            <span className="ms-auto flex items-center gap-1.5">
              <Button size="sm" variant="ghost" onClick={() => setRecorded(null)}>
                <T>Cancel</T>
              </Button>
              <Button size="sm" disabled={!canSave} onClick={save}>
                {isSaving ? gt`Saving` : gt({ context: "verb" })`Save`}
              </Button>
            </span>
          ) : (
            when
          )}
        </div>
        <div className="col-start-2 row-start-1 flex min-w-0 items-center gap-1 @min-[42rem]/shortcut-row:col-start-3">
          <div
            className={cn(
              "flex w-36 min-w-0 justify-end sm:w-44",
              // The row's own grid gives Cancel and Save the room beside the keys.
              recorded && "@min-[42rem]/shortcut-row:w-auto",
            )}
          >
            {readOnly ? (
              <ShortcutKeys shortcut={shortcut} />
            ) : (
              <ShortcutField
                recorded={recorded}
                shortcut={shortcut}
                editLabel={editLabel}
                fieldLabel={fieldLabel}
                onRecordedChange={setRecorded}
                onSubmit={save}
              />
            )}
          </div>
          <div className="w-7 shrink-0">
            {menu && !readOnly ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost-muted"
                      size="icon-sm"
                      disabled={isSaving}
                      aria-label={menuLabel}
                    />
                  }
                >
                  <MoreVertical />
                </MenuTrigger>
                <MenuPopup align="end">{menu}</MenuPopup>
              </Menu>
            ) : null}
          </div>
        </div>
      </div>
      {problem ? <ShortcutProblem>{problem}</ShortcutProblem> : null}
    </div>
  );
}

function rowKeybindingTarget(row: KeybindingRow): ServerRemoveKeybindingInput {
  return {
    command: row.command,
    key: row.key,
    ...(row.when.trim().length > 0 ? { when: row.when } : {}),
  };
}

interface KeybindingRowActions {
  /** The keys can be looked up but not changed from here. */
  readOnly: boolean;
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

function SourceBadge({ source }: { source: KeybindingRow["source"] }) {
  const m = useMessages();
  if (source === "Default") return null;
  return <Badge variant="secondary">{m(KEYBINDING_SOURCE_LABELS[source])}</Badge>;
}

const KeybindingSettingsRow = memo(function KeybindingSettingsRow(props: KeybindingRowProps) {
  const {
    row,
    isSaving,
    anchorId,
    readOnly,
    allRows,
    variables,
    onSave,
    onReset,
    onUnassign,
    onRemove,
  } = props;
  const gt = useGT();
  const m = useMessages();
  const name = commandLabel(row.command, m);
  const shortcut = row.isUnassigned || !row.binding ? null : row.binding.shortcut;
  const canReset = row.source === "Custom" && row.defaultKey !== null;
  const canUnassign = row.source === "Default" && row.binding !== null && !row.isUnassigned;
  // Reset to default is the way back; removing would drop the default for good.
  const canRemove = row.source !== "Default" && !row.isUnassigned;
  // Giving an unassigned row a shortcut brings back its default condition.
  const when = row.isUnassigned ? row.defaultWhen : row.when;
  const save = (key: string, nextWhen: string) =>
    onSave({
      command: row.command,
      key,
      ...(nextWhen.trim().length > 0 ? { when: nextWhen } : {}),
      ...(row.binding ? { replace: rowKeybindingTarget(row) } : {}),
    });

  return (
    <ShortcutRow
      anchorId={anchorId}
      readOnly={readOnly}
      name={name}
      nameTooltip={row.command}
      badge={<SourceBadge source={row.source} />}
      when={
        shortcut === null ? null : (
          <WhenClauseControl
            editLabel={gt`Edit when clause for ${{ command: name }}`}
            readOnly={readOnly}
            value={row.binding?.whenAst}
            variables={variables}
            onSave={(next) => {
              const expression = whenAstToExpression(next);
              if (expression !== row.when) save(row.key, expression);
            }}
          />
        )
      }
      shortcut={shortcut}
      editLabel={gt`Edit shortcut for ${{ command: name }}: ${{
        shortcut:
          shortcut === null
            ? gt({ context: "keyboard shortcut with no key assigned" })`Unassigned`
            : formatShortcutLabel(shortcut),
      }}`}
      fieldLabel={gt`Keybinding for ${{ command: name }}`}
      menuLabel={gt`Actions for ${{ command: name }}`}
      menu={
        canReset || canUnassign || canRemove ? (
          <>
            {canReset ? (
              <MenuItem disabled={isSaving} onClick={() => onReset(row)}>
                <T>Reset to default</T>
              </MenuItem>
            ) : null}
            {canUnassign ? (
              <MenuItem disabled={isSaving} onClick={() => onUnassign(row)}>
                {gt({ context: "verb, removes the key from a keyboard shortcut" })`Unassign`}
              </MenuItem>
            ) : null}
            {canRemove ? (
              <MenuItem variant="destructive" disabled={isSaving} onClick={() => onRemove(row)}>
                {gt({ context: "verb, removes a keybinding" })`Remove`}
              </MenuItem>
            ) : null}
          </>
        ) : null
      }
      isSaving={isSaving}
      renderProblem={(recorded) => {
        const labels =
          recorded === null
            ? row.conflicts
            : keybindingConflictLabels(
                allRows,
                { rowId: row.id, key: recorded, when },
                navigator.platform,
                m,
              );
        return labels.length > 0 ? <ConflictText labels={labels} /> : null;
      }}
      onSave={(key) => save(key, when)}
    />
  );
});

/** Commenting on a region is a feature of this device, so its keys are not in the server's file. */
function RegionShortcutRow({ rows }: { rows: ReadonlyArray<KeybindingRow> }) {
  const gt = useGT();
  const { shortcut, key, setKey } = useRegionShortcut();
  const [version, setVersion] = useState(0);
  const renderProblem = (recorded: string | null) => {
    const parsed = recorded === null ? null : parseKeybindingShortcut(recorded);
    if (!parsed) return null;
    if (!(parsed.modKey || parsed.ctrlKey || parsed.metaKey || parsed.altKey)) {
      return gt`Include Command, Control or Alt.`;
    }
    const taken = rows.some(
      (row) =>
        !row.isUnassigned &&
        row.binding !== null &&
        shortcutConflictKey(row.binding.shortcut) === shortcutConflictKey(parsed),
    );
    return taken ? gt`Already assigned. Try another shortcut.` : null;
  };
  return (
    <ShortcutRow
      key={version}
      name={gt`Comment on a region`}
      badge={key === defaultRegionKey ? null : <SourceBadge source="Custom" />}
      when={
        <span className="truncate text-xs text-muted-foreground">
          <T>In file previews, on this device</T>
        </span>
      }
      shortcut={shortcut}
      editLabel={gt`Change region shortcut`}
      fieldLabel={gt`Region shortcut`}
      menuLabel={gt`Actions for commenting on a region`}
      menu={
        key === defaultRegionKey ? null : (
          <MenuItem onClick={() => setKey(defaultRegionKey)}>
            <T>Reset to default</T>
          </MenuItem>
        )
      }
      isSaving={false}
      renderProblem={renderProblem}
      blocks
      onSave={(next) => {
        setKey(next);
        setVersion(version + 1);
      }}
    />
  );
}

/** Nine numbered shortcuts on one line, until someone wants a single one. */
function JumpRows({
  rows,
  startOpen,
  children,
}: {
  rows: ReadonlyArray<KeybindingRow>;
  startOpen: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(startOpen);
  const first = rows[0]!;
  const last = rows.at(-1)!;
  const number = (row: KeybindingRow) => row.command.slice(row.command.lastIndexOf(".") + 1);
  if (open) return children;
  return (
    <div data-slot="settings-row" className="@container/shortcut-row py-1.5">
      <div className="flex min-h-8 items-center justify-between gap-4">
        <h3 className="min-w-0 text-sm font-medium">
          <button
            type="button"
            aria-expanded={false}
            onClick={() => setOpen(true)}
            className="group/jump flex cursor-pointer items-center gap-1.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {first.command.startsWith("thread.")
              ? gt`Go to thread ${{ first: number(first) }} to ${{ last: number(last) }}`
              : gt`Pick model ${{ first: number(first) }} to ${{ last: number(last) }}`}
            <ChevronRightIcon
              aria-hidden
              className="size-3.5 text-muted-foreground transition-colors group-hover/jump:text-foreground"
            />
          </button>
        </h3>
        <span className="flex items-center gap-1.5 pe-9.5 text-xs text-muted-foreground">
          {first.binding ? <KeybindingPill shortcut={first.binding.shortcut} /> : null}
          {gt({ context: "between the first and last shortcut of a range" })`to`}
          {last.binding ? <KeybindingPill shortcut={last.binding.shortcut} /> : null}
        </span>
      </div>
    </div>
  );
}

function AddKeybindingDialog({
  commandOptions,
  allRows,
  variables,
  isSaving,
  onSave,
  onClose,
}: {
  commandOptions: ReadonlyArray<KeybindingCommandOption>;
  allRows: ReadonlyArray<KeybindingRow>;
  variables: ReadonlyArray<WhenVariableOption>;
  isSaving: boolean;
  onSave: (input: ServerUpsertKeybindingInput) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [command, setCommand] = useState<KeybindingCommand | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [isListening, setIsListening] = useState(false);
  const [when, setWhen] = useState<KeybindingWhenNode | undefined>(undefined);
  const expression = whenAstToExpression(when);
  const conflictLabels =
    key === null
      ? []
      : keybindingConflictLabels(
          allRows,
          { rowId: "new", key, when: expression },
          navigator.platform,
          m,
        );
  const save = () => {
    if (command === null || key === null) return;
    onSave({ command, key, ...(expression ? { when: expression } : {}) });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Add keybinding</T>
          </DialogTitle>
          <DialogDescription>
            <T>Choose a command, then press the keys that should run it.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-5">
            <div className="grid gap-1.5">
              <Label render={<span />}>
                <T>Command</T>
              </Label>
              <CommandSelect
                command={command}
                commandOptions={commandOptions}
                allRows={allRows}
                onChange={setCommand}
              />
            </div>
            <div className="grid gap-1.5">
              <Label render={<span />}>
                <T>Shortcut</T>
              </Label>
              <div className="flex min-h-14 items-center justify-center rounded-lg border border-foreground/10 bg-foreground/[0.03] px-3 py-2">
                {key === null && !isListening ? (
                  <Button size="sm" variant="outline" onClick={() => setIsListening(true)}>
                    <T>Record shortcut</T>
                  </Button>
                ) : (
                  <ShortcutField
                    recorded={isListening ? "" : null}
                    shortcut={key === null ? null : parseKeybindingShortcut(key)}
                    editLabel={gt`Change shortcut`}
                    fieldLabel={gt`Keybinding for new keybinding`}
                    onRecordedChange={(next) => {
                      setIsListening(next === "");
                      if (next) setKey(next);
                    }}
                    onSubmit={() => undefined}
                  />
                )}
              </div>
              {conflictLabels.length > 0 ? (
                <ShortcutProblem>
                  <ConflictText labels={conflictLabels} />
                </ShortcutProblem>
              ) : null}
            </div>
            <div className="grid gap-1.5 border-t border-foreground/10 pt-4">
              <Label render={<span />}>
                <T>When it works</T>
              </Label>
              <div className="flex min-w-0">
                <WhenClauseControl
                  variant="field"
                  editLabel={gt`Edit when clause for new keybinding`}
                  value={when}
                  variables={variables}
                  onSave={setWhen}
                />
              </div>
            </div>
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={isSaving || command === null || key === null} onClick={save}>
            {isSaving ? gt`Saving` : gt({ context: "verb" })`Save`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function CommandSelect({
  command: selected,
  commandOptions,
  allRows,
  onChange,
}: {
  command: KeybindingCommand | null;
  commandOptions: ReadonlyArray<KeybindingCommandOption>;
  allRows: ReadonlyArray<KeybindingRow>;
  onChange: (command: KeybindingCommand) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const shortcutsByCommand = new Map<
    KeybindingCommand,
    Array<{ id: string; label: string; when: string }>
  >();
  for (const row of allRows) {
    for (const label of row.previewLabels) {
      const shortcuts = shortcutsByCommand.get(row.command) ?? [];
      shortcuts.push({ id: `${row.id}:${label}`, label, when: row.when });
      shortcutsByCommand.set(row.command, shortcuts);
    }
  }
  return (
    <Combobox
      items={commandOptions}
      itemToStringLabel={(command) => commandLabel(command, m)}
      filter={(command, query) => commandMatchesQuery(command, query, m)}
      autoHighlight
      value={selected}
      onValueChange={(value) => value && onChange(value)}
    >
      <ComboboxTrigger
        aria-label={gt`Command`}
        render={<SelectButton size="sm" />}
        className="w-full"
      >
        {selected ? commandLabel(selected, m) : gt`Choose a command`}
      </ComboboxTrigger>
      <ComboboxPopup aria-label={gt`Command`} className="w-96">
        <ComboboxSearchInput
          autoFocus
          placeholder={gt({ context: "search field placeholder" })`Search`}
          aria-label={gt({ context: "search field placeholder" })`Search`}
        />
        <ComboboxEmpty>{gt`No results found.`}</ComboboxEmpty>
        <ComboboxList>
          {(command: KeybindingCommandOption) => {
            const shortcuts = shortcutsByCommand.get(command);
            return (
              <ComboboxItem key={command} value={command}>
                <div className="flex min-w-0 flex-1 items-center justify-between gap-3">
                  <span>{commandLabel(command, m)}</span>
                  {shortcuts && (
                    <span className="flex shrink-0 flex-col items-end gap-1">
                      {shortcuts.map((shortcut) => (
                        <Kbd variant="keycap" key={shortcut.id} title={shortcut.when || undefined}>
                          {shortcut.label}
                        </Kbd>
                      ))}
                    </span>
                  )}
                </div>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

function KeybindingsGroupSection({
  group,
  anchorIds,
  open,
  onOpenChange,
  unfolded,
  targetCommandId,
  region,
  savingCommand,
  ...rowActions
}: KeybindingRowActions & {
  group: KeybindingGroup;
  anchorIds: ReadonlyMap<string, string>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Shows every row, for a search or a filter. */
  unfolded: boolean;
  targetCommandId: string;
  region: ReactNode;
  savingCommand: KeybindingCommand | null;
}) {
  const gt = useGT();
  const m = useMessages();
  // Rows are heavy, so a group builds them the first time it opens and keeps them for its closing.
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  const count = group.rows.length + (region ? 1 : 0);
  const changed = group.rows.filter((row) => row.source === "Custom").length;
  const conflicts = group.rows.filter((row) => row.conflicts.length > 0).length;
  const summary = [
    gt`${plural({ count }, { one: part`${{ count }} shortcut`, other: part`${{ count }} shortcuts` })}`,
    ...(changed > 0 ? [gt`${{ count: changed }} changed`] : []),
    ...(conflicts > 0
      ? [
          gt`${plural(
            { count: conflicts },
            {
              one: part`${{ count: conflicts }} conflict`,
              other: part`${{ count: conflicts }} conflicts`,
            },
          )}`,
        ]
      : []),
  ].join(", ");
  const renderRow = (row: KeybindingRow) => (
    <KeybindingSettingsRow
      key={row.id}
      row={row}
      anchorId={anchorIds.get(row.id)}
      isSaving={savingCommand === row.command}
      {...rowActions}
    />
  );
  return (
    <SettingsSection
      id={`keybindings-${group.id}`}
      title={m(group.title)}
      collapsible
      summary={summary}
      open={open}
      onOpenChange={onOpenChange}
    >
      {opened ? (
        <>
          {(unfolded ? group.rows : foldJumpRows(group.rows)).map((entry) =>
            "command" in entry ? (
              renderRow(entry)
            ) : (
              <JumpRows
                key={entry[0]!.command}
                rows={entry}
                startOpen={entry.some((row) => anchorIds.get(row.id) === targetCommandId)}
              >
                {entry.map(renderRow)}
              </JumpRows>
            ),
          )}
          {region}
        </>
      ) : null}
    </SettingsSection>
  );
}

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
  const m = useMessages();
  const merged = mergeWithDefaultKeybindings(serverKeybindings ?? []);
  return {
    commandOptions: buildKeybindingCommandOptions(merged),
    allRows: buildKeybindingRows(merged, navigator.platform, sendShortcut, m),
  };
}

export function KeybindingsSettingsPanel() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const {
    scope,
    environment: primaryEnvironment,
    connectedEnvironments,
    configPending,
  } = useSettingsScope();
  const canOpenKeybindingsFile = useEnvironmentScope(
    primaryEnvironment?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const writableIds = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  const projectScoped = scope.kind === "project" || scope.kind === "checkout";
  const canWriteSettings =
    !projectScoped &&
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
  const [filter, setFilter] = useState<KeybindingFilter>("all");
  const [savingCommand, setSavingCommand] = useState<KeybindingCommand | null>(null);
  const [isAddingBinding, setIsAddingBinding] = useState(false);
  const searchTargetId = useLocation({ select: (location) => location.hash.replace(/^#/, "") });
  const [handledSearchTargetId, setHandledSearchTargetId] = useState("");
  const [lastTargetId, setLastTargetId] = useState("");
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set(["navigation"]));
  const setGroupOpen = (id: string, open: boolean) =>
    setOpenGroups((current) => {
      const next = new Set(current);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });

  if (searchTargetId !== handledSearchTargetId) {
    setHandledSearchTargetId(searchTargetId);
    if (searchTargetId.startsWith("keybinding-")) {
      setQuery("");
      setFilter("all");
      setLastTargetId(searchTargetId);
      const command = searchTargetId.slice("keybinding-".length) as KeybindingCommand;
      setGroupOpen(keybindingGroupId(command), true);
    }
  }
  const whenVariables = buildWhenVariableOptions();
  const { commandOptions, allRows } = useKeybindingCatalog();
  const filtering = query.trim().length > 0 || filter !== "all";
  const showRegion =
    filter === "all" &&
    query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .every((word) => "comment on a region annotate file preview pdf image html".includes(word));
  const ownRows = allRows.filter((row) => !isForOtherPlatform(row));
  const groups = groupKeybindingRows(
    filterKeybindingRows(ownRows, query, m).filter((row) => keybindingRowPassesFilter(row, filter)),
  );
  const shownGroups = useDeferredValue(
    showRegion && !groups.some((group) => group.id === "preview")
      ? [...groups, { id: "preview", title: gt`Preview & diff`, rows: [] }]
      : groups,
  );
  const anchorIds = keybindingAnchorIds(shownGroups.flatMap((group) => group.rows));
  const filterOptions: ReadonlyArray<readonly [KeybindingFilter, string]> = [
    ["all", gt`All shortcuts`],
    ["changed", gt`Changed by you`],
    ["conflicts", gt`With conflicts`],
    ["unassigned", gt({ context: "keyboard shortcut with no key assigned" })`Unassigned`],
  ];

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
        title: gt`Unable to open keybindings file`,
        description:
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`The keybindings file was not opened.`,
        type: "error",
      });
    })();
  };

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
        if (closesNewRow) setIsAddingBinding(false);
        return;
      }
      if (!isAtomCommandInterrupted(failed)) {
        const error = squashAtomCommandFailure(failed);
        toastManager.add({
          title: gt`Unable to save keybinding`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`The keybinding was not saved.`,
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
          title: gt`Unable to remove keybinding`,
          description:
            error instanceof Error
              ? (thrownErrorMessage(error, m) ?? error.message)
              : gt`The keybinding was not removed.`,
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

  const rowActions: KeybindingRowActions = {
    readOnly: !canWriteSettings,
    allRows,
    variables: whenVariables,
    onSave: saveKeybinding,
    onReset: resetKeybinding,
    onUnassign: unassignKeybinding,
    onRemove: removeKeybinding,
  };

  return (
    <SettingsPageContainer
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={!canWriteSettings}
          onClick={() => setIsAddingBinding(true)}
        >
          <PlusIcon aria-hidden />
          <T>Add keybinding</T>
        </Button>
      }
    >
      <SettingsSection {...searchableSetting("keybindings")} hideTitle variant="plain">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <KeybindingsSearchInput query={query} onChange={setQuery} />
            <Select
              value={filter}
              onValueChange={(next) => {
                if (next) setFilter(next);
              }}
            >
              <SelectTrigger size="sm" className="w-44 shrink-0" aria-label={gt`Show`}>
                <SelectValue>{filterOptions.find(([value]) => value === filter)?.[1]}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {filterOptions.map(([value, label]) => (
                  <SelectItem key={value} hideIndicator value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          {!canWriteSettings ? (
            <SettingsNote>
              {projectScoped
                ? gt`Environment-wide setting. Select All projects to change it.`
                : configPending
                  ? gt`Loading…`
                  : connectedEnvironments.length === 0
                    ? gt`Connect an environment to change keybindings.`
                    : gt`This connection can view keybindings but cannot change them.`}
            </SettingsNote>
          ) : !isElectron ? (
            <p className="text-xs text-muted-foreground">
              <T>The browser keeps some shortcuts for itself. The desktop app gets them all.</T>
            </p>
          ) : null}
        </div>
      </SettingsSection>

      <div className="flex flex-col gap-6">
        {shownGroups.map((group) => (
          <KeybindingsGroupSection
            key={group.id}
            group={group}
            anchorIds={anchorIds}
            open={filtering || openGroups.has(group.id)}
            onOpenChange={(open) => {
              if (!filtering) setGroupOpen(group.id, open);
            }}
            unfolded={filtering}
            targetCommandId={lastTargetId}
            region={
              group.id === "preview" && showRegion ? <RegionShortcutRow rows={allRows} /> : null
            }
            savingCommand={savingCommand}
            {...rowActions}
          />
        ))}
        {shownGroups.length === 0 ? (
          <SettingsEmpty
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                <T>Show all</T>
              </Button>
            }
          >
            {query.trim().length > 0 ? (
              <T>No shortcut matches your search.</T>
            ) : filter === "changed" ? (
              <T>You have not changed any shortcut.</T>
            ) : filter === "conflicts" ? (
              <T>No two shortcuts use the same keys.</T>
            ) : (
              <T>Every command has a shortcut.</T>
            )}
          </SettingsEmpty>
        ) : null}
      </div>

      <SettingsSection title={gt`Keybindings file`} hideTitle>
        <SettingsRow
          title="keybindings.json"
          description={
            keybindingsConfigPath && canOpenKeybindingsFile
              ? gt`Every change you make here, as a file you can edit.`
              : gt`This connection cannot open files on the environment.`
          }
          control={
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!keybindingsConfigPath || !canOpenKeybindingsFile}
              onClick={openKeybindingsFile}
            >
              <T>Open in editor</T>
            </Button>
          }
        />
      </SettingsSection>

      {isAddingBinding ? (
        <AddKeybindingDialog
          commandOptions={commandOptions}
          allRows={allRows}
          variables={whenVariables}
          isSaving={savingCommand !== null}
          onSave={(input) => saveKeybinding(input, true)}
          onClose={() => setIsAddingBinding(false)}
        />
      ) : null}
    </SettingsPageContainer>
  );
}
