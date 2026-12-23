import {
  dedupeProviderSkillsByName,
  isProviderSkillUserInvocable,
  providerSkillSearchText,
} from "@t3tools/client-runtime/providerSkills";
import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_COMPOSER_SHORTCUT_LIMIT,
  MAX_PINNED_COMPOSER_SHORTCUTS,
  MIN_COMPOSER_SHORTCUT_LIMIT,
  type ComposerShortcutAction,
  type ComposerShortcutDisplay,
  type ComposerShortcutEntry,
  type ComposerShortcutScope,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { T, useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BoxIcon,
  CheckIcon,
  MessageSquareTextIcon,
  PlusIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { getClientSettings, subscribeClientSettings } from "../../hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { useEnvironmentProviders } from "~/state/environments";
import { sameComposerShortcuts } from "../chat/composerShortcutChips.logic";
import { clearComposerSkillUsage, useComposerSkillUsage } from "../chat/composerSkillUsage";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const LIMIT_OPTIONS = Array.from(
  { length: MAX_COMPOSER_SHORTCUT_LIMIT - MIN_COMPOSER_SHORTCUT_LIMIT + 1 },
  (_, index) => MIN_COMPOSER_SHORTCUT_LIMIT + index,
);

function normalizeSkillKey(name: string): string {
  return providerSkillSearchText(name.trim());
}

// Module-level owner so remounts, restore-defaults, and cross-tab shortcut writes invalidate Undo.
const COMPOSER_SHORTCUTS_WRITE_TOKEN_STORAGE_KEY = "t3code:composer-shortcuts-write-token:v1";
let undoClearToastId: string | null = null;
let unsubscribeUndoClearWatch: (() => void) | null = null;
let shortcutMutationGeneration = 0;

function recordComposerShortcutsWrite(): string | null {
  if (typeof window === "undefined") return null;
  const token = randomUUID();
  try {
    window.localStorage.setItem(COMPOSER_SHORTCUTS_WRITE_TOKEN_STORAGE_KEY, token);
    return token;
  } catch {
    return null;
  }
}

function readComposerShortcutsProvenanceToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(COMPOSER_SHORTCUTS_WRITE_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function stopUndoClearWatch(): void {
  unsubscribeUndoClearWatch?.();
  unsubscribeUndoClearWatch = null;
}

function closeComposerShortcutsUndo(): void {
  shortcutMutationGeneration += 1;
  stopUndoClearWatch();
  if (undoClearToastId !== null) {
    const toastId = undoClearToastId;
    undoClearToastId = null;
    toastManager.close(toastId);
  }
}

export function invalidateComposerShortcutsUndo(): void {
  closeComposerShortcutsUndo();
  recordComposerShortcutsWrite();
}

export function ComposerShortcutsSettingsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const providersByEnvironment = useEnvironmentProviders();
  const usage = useComposerSkillUsage();

  const [promptLabel, setPromptLabel] = useState("");
  const [promptValue, setPromptValue] = useState("");
  const [manualSkillName, setManualSkillName] = useState("");

  const displayOptions: ReadonlyArray<{
    readonly value: ComposerShortcutDisplay;
    readonly label: string;
  }> = [
    { value: "always", label: gt`New and active threads` },
    { value: "new-thread", label: gt`New threads only` },
    { value: "off", label: gt({ context: "setting state, disabled" })`Off` },
  ];

  const actionOptions: ReadonlyArray<{
    readonly value: ComposerShortcutAction;
    readonly label: string;
  }> = [
    { value: "send", label: gt`Send immediately` },
    { value: "insert", label: gt`Insert into composer` },
  ];

  const chipActionOptions = [
    {
      value: "default" as const,
      label: gt({ context: "setting option, inherit default behavior" })`Default`,
    },
    { value: "send" as const, label: gt({ context: "verb, send message immediately" })`Send` },
    {
      value: "insert" as const,
      label: gt({ context: "verb, insert text into composer" })`Insert`,
    },
  ];

  const chipScopeOptions = [
    { value: "always" as const, label: gt`All threads` },
    { value: "new-thread" as const, label: gt`New only` },
    { value: "active-thread" as const, label: gt`Active only` },
  ];

  const skillBadgeLabel = gt({ context: "noun, agent skill chip badge" })`Skill`;
  const promptBadgeLabel = gt({ context: "noun, saved prompt chip badge" })`Prompt`;

  const allSkills: ServerProviderSkill[] = [];
  for (const providers of providersByEnvironment.values()) {
    for (const provider of providers) {
      for (const skill of provider.skills) {
        allSkills.push(skill);
      }
      for (const snapshot of provider.workspaceSnapshots ?? []) {
        for (const skill of snapshot.skills) {
          allSkills.push(skill);
        }
      }
    }
  }
  const availableSkills = dedupeProviderSkillsByName(
    allSkills.filter(isProviderSkillUserInvocable),
  ).toSorted((left, right) => {
    const leftCount = usage[normalizeSkillKey(left.name)]?.count ?? 0;
    const rightCount = usage[normalizeSkillKey(right.name)]?.count ?? 0;
    if (rightCount !== leftCount) return rightCount - leftCount;
    return left.name.localeCompare(right.name);
  });

  const pinnedShortcuts = settings.composerShortcuts;
  const pinnedSkillKeys = new Set(
    pinnedShortcuts
      .filter((entry) => entry.kind === "skill")
      .map((entry) => normalizeSkillKey(entry.value)),
  );
  const unpinnedSkills = availableSkills.filter(
    (skill) => !pinnedSkillKeys.has(normalizeSkillKey(skill.name)),
  );
  const canAddMore = pinnedShortcuts.length < MAX_PINNED_COMPOSER_SHORTCUTS;
  const usageCount = Object.keys(usage).length;

  const saveShortcuts = (next: ReadonlyArray<ComposerShortcutEntry>) => {
    invalidateComposerShortcutsUndo();
    updateSettings({ composerShortcuts: [...next] });
  };

  const pinSkill = (skillName: string, displayLabel?: string): boolean => {
    const trimmed = skillName.trim().replace(/^\$/u, "");
    if (trimmed.length === 0 || !canAddMore) return false;
    if (pinnedSkillKeys.has(normalizeSkillKey(trimmed))) return false;
    const label = displayLabel?.trim() || trimmed;
    if (label.length > 60) {
      toastManager.add({ type: "error", title: gt`Chip label cannot exceed 60 characters.` });
      return false;
    }
    if (trimmed.length > 4_000) {
      toastManager.add({
        type: "error",
        title: gt`Skill name cannot exceed 4,000 characters.`,
      });
      return false;
    }
    saveShortcuts([
      ...pinnedShortcuts,
      {
        id: `skill:${randomUUID()}`,
        kind: "skill",
        label,
        value: trimmed,
      },
    ]);
    return true;
  };

  const addCustomPrompt = () => {
    const trimmedLabel = promptLabel.trim();
    const trimmedValue = promptValue.trim();
    if (trimmedLabel.length === 0 || trimmedValue.length === 0 || !canAddMore) return;
    if (trimmedLabel.length > 60) {
      toastManager.add({ type: "error", title: gt`Prompt label cannot exceed 60 characters.` });
      return;
    }
    if (trimmedValue.length > 4_000) {
      toastManager.add({
        type: "error",
        title: gt`Prompt text cannot exceed 4,000 characters.`,
      });
      return;
    }
    saveShortcuts([
      ...pinnedShortcuts,
      {
        id: `prompt:${randomUUID()}`,
        kind: "prompt",
        label: trimmedLabel,
        value: trimmedValue,
      },
    ]);
    setPromptLabel("");
    setPromptValue("");
  };

  const moveShortcut = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= pinnedShortcuts.length) return;
    const next = [...pinnedShortcuts];
    const current = next[index];
    const swapped = next[target];
    if (!current || !swapped) return;
    next[index] = swapped;
    next[target] = current;
    saveShortcuts(next);
  };

  const updateShortcutEntry = (
    index: number,
    patch: {
      readonly action?: ComposerShortcutAction | undefined;
      readonly scope?: ComposerShortcutScope | undefined;
    },
  ) => {
    const next = pinnedShortcuts.map((entry, candidate) => {
      if (candidate !== index) return entry;
      const updated: ComposerShortcutEntry = {
        id: entry.id,
        kind: entry.kind,
        label: entry.label,
        value: entry.value,
        ...(patch.action !== undefined
          ? { action: patch.action }
          : entry.action !== undefined && !("action" in patch)
            ? { action: entry.action }
            : {}),
        ...(patch.scope !== undefined
          ? { scope: patch.scope }
          : entry.scope !== undefined && !("scope" in patch)
            ? { scope: entry.scope }
            : {}),
      };
      return updated;
    });
    saveShortcuts(next);
  };

  const removeShortcut = (index: number) => {
    saveShortcuts(pinnedShortcuts.filter((_, candidate) => candidate !== index));
  };

  const clearPinnedWithUndo = () => {
    const previous = [...pinnedShortcuts];
    if (previous.length === 0) return;
    closeComposerShortcutsUndo();
    const clearGeneration = shortcutMutationGeneration;
    const clearWriteToken = recordComposerShortcutsWrite();
    updateSettings({ composerShortcuts: [] });
    const hasStaleShortcuts = () =>
      shortcutMutationGeneration !== clearGeneration ||
      getClientSettings().composerShortcuts.length > 0 ||
      (clearWriteToken !== null && readComposerShortcutsProvenanceToken() !== clearWriteToken);
    const unsubscribeClientSettings = subscribeClientSettings(() => {
      if (shortcutMutationGeneration !== clearGeneration) return;
      if (hasStaleShortcuts()) {
        closeComposerShortcutsUndo();
      }
    });
    const handleStorage = (event: StorageEvent) => {
      if (event.key === COMPOSER_SHORTCUTS_WRITE_TOKEN_STORAGE_KEY || event.key === null) {
        if (shortcutMutationGeneration === clearGeneration) {
          if (
            clearWriteToken !== null &&
            readComposerShortcutsProvenanceToken() === clearWriteToken
          ) {
            return;
          }
          closeComposerShortcutsUndo();
        }
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("storage", handleStorage);
    }
    unsubscribeUndoClearWatch = () => {
      unsubscribeClientSettings();
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", handleStorage);
      }
    };
    const toastId = toastManager.add({
      title: gt`Cleared pinned quick chips`,
      onClose: () => {
        if (undoClearToastId === toastId) {
          undoClearToastId = null;
          stopUndoClearWatch();
        }
      },
      actionProps: {
        children: gt({ context: "verb, revert action" })`Undo`,
        onClick: () => {
          if (hasStaleShortcuts()) {
            closeComposerShortcutsUndo();
            return;
          }
          invalidateComposerShortcutsUndo();
          updateSettings({ composerShortcuts: previous });
        },
      },
    });
    undoClearToastId = toastId;
  };

  const isPinnedDirty = !sameComposerShortcuts(
    pinnedShortcuts,
    DEFAULT_UNIFIED_SETTINGS.composerShortcuts,
  );

  return (
    <SettingsSection id="composer-quick-chips" title={gt`Quick chips`}>
      <SettingsRow
        {...setting("composer-shortcut-display")}
        description={gt`Show one-click skill and prompt chips above the composer when the input is empty.`}
        resetAction={
          settings.composerShortcutDisplay !== DEFAULT_UNIFIED_SETTINGS.composerShortcutDisplay ? (
            <SettingResetButton
              ariaLabel={gt`Reset quick chips visibility to default`}
              onClick={() =>
                updateSettings({
                  composerShortcutDisplay: DEFAULT_UNIFIED_SETTINGS.composerShortcutDisplay,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.composerShortcutDisplay}
            onValueChange={(value) => {
              if (value === "always" || value === "new-thread" || value === "off") {
                updateSettings({ composerShortcutDisplay: value });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-auto min-w-0" aria-label={gt`Quick chips`}>
              <SelectValue>
                {
                  displayOptions.find((option) => option.value === settings.composerShortcutDisplay)
                    ?.label
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {displayOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  <span className="flex items-center justify-between gap-4">
                    {option.label}
                    {settings.composerShortcutDisplay === option.value && (
                      <CheckIcon aria-hidden="true" />
                    )}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        {...setting("composer-shortcut-action")}
        description={
          settings.composerShortcutAction === "send"
            ? gt`Clicking a pinned or previously used chip sends immediately. Shift-click inserts into the composer instead.`
            : gt`Clicking a chip inserts into the composer so you can add context. Shift-click sends immediately.`
        }
        resetAction={
          settings.composerShortcutAction !== DEFAULT_UNIFIED_SETTINGS.composerShortcutAction ? (
            <SettingResetButton
              ariaLabel={gt`Reset quick chip click behavior to default`}
              onClick={() =>
                updateSettings({
                  composerShortcutAction: DEFAULT_UNIFIED_SETTINGS.composerShortcutAction,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={settings.composerShortcutAction}
            onValueChange={(value) => {
              if (value === "send" || value === "insert") {
                updateSettings({ composerShortcutAction: value });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-auto min-w-0"
              aria-label={gt`Chip click behavior`}
            >
              <SelectValue>
                {
                  actionOptions.find((option) => option.value === settings.composerShortcutAction)
                    ?.label
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {actionOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  <span className="flex items-center justify-between gap-4">
                    {option.label}
                    {settings.composerShortcutAction === option.value && (
                      <CheckIcon aria-hidden="true" />
                    )}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        {...setting("composer-shortcut-limit")}
        description={gt`Pinned chips appear first in fixed order. Remaining slots fill from your most-used skills on this device.`}
        resetAction={
          settings.composerShortcutLimit !== DEFAULT_UNIFIED_SETTINGS.composerShortcutLimit ? (
            <SettingResetButton
              ariaLabel={gt`Reset maximum quick chips to default`}
              onClick={() =>
                updateSettings({
                  composerShortcutLimit: DEFAULT_UNIFIED_SETTINGS.composerShortcutLimit,
                })
              }
            />
          ) : null
        }
        control={
          <Select
            value={String(settings.composerShortcutLimit)}
            onValueChange={(value) => {
              const parsed = Number(value);
              if (
                Number.isInteger(parsed) &&
                parsed >= MIN_COMPOSER_SHORTCUT_LIMIT &&
                parsed <= MAX_COMPOSER_SHORTCUT_LIMIT
              ) {
                updateSettings({ composerShortcutLimit: parsed });
              }
            }}
          >
            <SelectTrigger size="sm" className="w-20 min-w-0" aria-label={gt`Maximum chips`}>
              <SelectValue>{String(settings.composerShortcutLimit)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {LIMIT_OPTIONS.map((count) => (
                <SelectItem key={count} value={String(count)}>
                  <span className="flex items-center justify-between gap-4">
                    {count}
                    {settings.composerShortcutLimit === count && <CheckIcon aria-hidden="true" />}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      <SettingsRow
        {...setting("composer-pinned-shortcuts")}
        description={gt`Pin favorite skills or reusable prompts in a fixed order, with optional per-chip click behavior and thread scope.`}
        resetAction={
          isPinnedDirty ? (
            <SettingResetButton
              ariaLabel={gt`Clear pinned quick chips`}
              onClick={clearPinnedWithUndo}
            />
          ) : null
        }
      >
        <div className="flex flex-col gap-3 pt-3 pb-1">
          {pinnedShortcuts.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              {pinnedShortcuts.map((entry, index) => (
                <div
                  key={entry.id}
                  data-pinned-shortcut-row={entry.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-2.5 py-2"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    {entry.kind === "skill" ? (
                      <BoxIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    ) : (
                      <MessageSquareTextIcon
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-hidden
                      />
                    )}
                    <div className="flex min-w-0 flex-col">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {entry.label}
                        </span>
                        <Badge variant="outline" size="sm">
                          {entry.kind === "skill" ? skillBadgeLabel : promptBadgeLabel}
                        </Badge>
                      </div>
                      <span className="truncate text-xs text-muted-foreground">
                        {entry.kind === "skill" ? `$${entry.value}` : entry.value}
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <Select
                      value={entry.action ?? "default"}
                      onValueChange={(value) => {
                        if (value === "default") {
                          updateShortcutEntry(index, { action: undefined });
                        } else if (value === "send" || value === "insert") {
                          updateShortcutEntry(index, { action: value });
                        }
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-auto min-w-0"
                        aria-label={gt`Click action for ${{ label: entry.label }}`}
                      >
                        <SelectValue>
                          {
                            chipActionOptions.find(
                              (option) => option.value === (entry.action ?? "default"),
                            )?.label
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {chipActionOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Select
                      value={entry.scope ?? "always"}
                      onValueChange={(value) => {
                        if (value === "always") {
                          updateShortcutEntry(index, { scope: undefined });
                        } else if (value === "new-thread" || value === "active-thread") {
                          updateShortcutEntry(index, { scope: value });
                        }
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-auto min-w-0"
                        aria-label={gt`Thread scope for ${{ label: entry.label }}`}
                      >
                        <SelectValue>
                          {
                            chipScopeOptions.find(
                              (option) => option.value === (entry.scope ?? "always"),
                            )?.label
                          }
                        </SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end" alignItemWithTrigger={false}>
                        {chipScopeOptions.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={index === 0}
                      aria-label={gt`Move ${{ label: entry.label }} up`}
                      onClick={() => moveShortcut(index, -1)}
                    >
                      <ArrowUpIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      disabled={index === pinnedShortcuts.length - 1}
                      aria-label={gt`Move ${{ label: entry.label }} down`}
                      onClick={() => moveShortcut(index, 1)}
                    >
                      <ArrowDownIcon />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost-destructive"
                      aria-label={gt`Remove ${{ label: entry.label }}`}
                      onClick={() => removeShortcut(index)}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>
                No pinned chips yet. Your most-used skills fill the row automatically until you pin
                favorites.
              </T>
            </p>
          )}

          {canAddMore ? (
            <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/10 p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                {unpinnedSkills.length > 0 ? (
                  <Select
                    value=""
                    onValueChange={(value) => {
                      const picked = unpinnedSkills.find((skill) => skill.name === value);
                      if (picked) {
                        pinSkill(picked.name, formatProviderSkillDisplayName(picked));
                      }
                    }}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full sm:w-56"
                      aria-label={gt`Pin an installed skill`}
                    >
                      <SelectValue placeholder={gt`Pin a skill…`} />
                    </SelectTrigger>
                    <SelectPopup align="start" alignItemWithTrigger={false}>
                      {unpinnedSkills.map((skill) => (
                        <SelectItem key={skill.name} value={skill.name}>
                          {formatProviderSkillDisplayName(skill)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : (
                  <div className="flex flex-1 items-center gap-1.5">
                    <Input
                      size="sm"
                      value={manualSkillName}
                      onChange={(event) => setManualSkillName(event.target.value)}
                      placeholder={gt`Skill name (for example catch-up)`}
                      aria-label={gt`Skill name to pin`}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={manualSkillName.trim().length === 0}
                      onClick={() => {
                        if (pinSkill(manualSkillName)) {
                          setManualSkillName("");
                        }
                      }}
                    >
                      <PlusIcon />
                      <T>Pin skill</T>
                    </Button>
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center">
                  <Input
                    size="sm"
                    className="sm:w-44"
                    value={promptLabel}
                    onChange={(event) => setPromptLabel(event.target.value)}
                    placeholder={gt`Prompt label`}
                    aria-label={gt`Quick prompt label`}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={promptLabel.trim().length === 0 || promptValue.trim().length === 0}
                    onClick={addCustomPrompt}
                  >
                    <PlusIcon />
                    <T>Add prompt</T>
                  </Button>
                </div>
                <Textarea
                  rows={2}
                  size="sm"
                  value={promptValue}
                  onChange={(event) => setPromptValue(event.target.value)}
                  placeholder={gt`Reusable prompt text…`}
                  aria-label={gt`Quick prompt text`}
                />
              </div>
            </div>
          ) : null}

          {usageCount > 0 ? (
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <span className="text-xs text-muted-foreground">
                <T>Local usage ranking is stored only on this device.</T>
              </span>
              <Button size="xs" variant="ghost-muted" onClick={clearComposerSkillUsage}>
                <T>Clear skill usage</T>
              </Button>
            </div>
          ) : null}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
