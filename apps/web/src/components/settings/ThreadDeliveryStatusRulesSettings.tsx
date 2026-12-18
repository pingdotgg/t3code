import {
  DEFAULT_THREAD_DELIVERY_STATUS_RULES,
  MAX_THREAD_DELIVERY_STATUS_CONDITION_LENGTH,
  MAX_THREAD_DELIVERY_STATUS_LABEL_LENGTH,
  MAX_THREAD_DELIVERY_STATUS_RULES,
  THREAD_DELIVERY_STATUS_BUILTIN_ICONS,
  THREAD_DELIVERY_STATUS_TONES,
  threadDeliveryStatusRulesEqual,
  type ThreadDeliveryStatusBuiltinIcon,
  type ThreadDeliveryStatusIcon,
  type ThreadDeliveryStatusRule,
  type ThreadDeliveryStatusTone,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { firstEmoji } from "../../projectIconOptions";
import {
  resolveThreadDeliveryStatusLabel,
  THREAD_DELIVERY_STATUS_ICON_TONE_CLASS,
  threadDeliveryStatusBadgeProps,
  ThreadDeliveryStatusBuiltinGlyph,
  ThreadDeliveryStatusIconGlyph,
} from "../ThreadDeliveryStatusBadge";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const STATUS_EMOJIS = [
  "🚀",
  "✅",
  "👀",
  "⏳",
  "🔀",
  "📤",
  "📝",
  "🧪",
  "🐛",
  "🔥",
  "⚠️",
  "🚫",
  "🔒",
  "💬",
  "🎯",
  "🎉",
  "✨",
  "🛠️",
  "📌",
  "🏷️",
  "🚧",
  "💡",
  "📦",
  "❤️",
] as const;

const TONE_SWATCH_CLASS: Record<ThreadDeliveryStatusTone, string> = {
  amber: "bg-amber-500",
  blue: "bg-sky-500",
  purple: "bg-violet-500",
  green: "bg-emerald-500",
  red: "bg-rose-500",
  gray: "bg-zinc-500",
};

interface DraftRule {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly condition: string;
  readonly icon: ThreadDeliveryStatusIcon;
  readonly tone: ThreadDeliveryStatusTone;
  readonly persistAcrossTurns: boolean;
  readonly enabled: boolean;
}

function toDraftRules(rules: ReadonlyArray<ThreadDeliveryStatusRule>): ReadonlyArray<DraftRule> {
  return rules.map((rule) => ({ ...rule, key: rule.id }));
}

function toValidRules(
  drafts: ReadonlyArray<DraftRule>,
): ReadonlyArray<ThreadDeliveryStatusRule> | null {
  const valid: Array<ThreadDeliveryStatusRule> = [];
  for (const draft of drafts) {
    const label = draft.label.trim();
    const condition = draft.condition.trim();
    if (!label || !condition) return null;
    valid.push({
      id: draft.id,
      label: label.slice(0, MAX_THREAD_DELIVERY_STATUS_LABEL_LENGTH),
      condition: condition.slice(0, MAX_THREAD_DELIVERY_STATUS_CONDITION_LENGTH),
      icon: draft.icon,
      tone: draft.tone,
      persistAcrossTurns: draft.persistAcrossTurns,
      enabled: draft.enabled,
    });
  }
  return valid;
}

function createRuleId(existing: ReadonlyArray<DraftRule>): string {
  const used = new Set(existing.map((rule) => rule.id));
  for (let index = 1; index < 1000; index += 1) {
    const candidate = `custom-${index}`;
    if (!used.has(candidate)) return candidate;
  }
  return `custom-${Date.now().toString(36)}`;
}

function builtinIconLabel(
  name: ThreadDeliveryStatusBuiltinIcon,
  gt: ReturnType<typeof useGT>,
): string {
  switch (name) {
    case "git-commit":
      return gt({ context: "thread status icon name" })`Commit`;
    case "cloud-upload":
      return gt({ context: "thread status icon name" })`Push`;
    case "eye":
      return gt({ context: "thread status icon name" })`Review`;
    case "git-merge":
      return gt({ context: "thread status icon name" })`Merge`;
    case "git-merge-solid":
      return gt({ context: "thread status icon name" })`Merged (filled)`;
    case "rocket":
      return gt({ context: "thread status icon name" })`Deploy`;
    case "rocket-solid":
      return gt({ context: "thread status icon name" })`Deploy (filled)`;
    case "check-circle":
      return gt({ context: "thread status icon name" })`Check`;
    case "clock":
      return gt({ context: "thread status icon name" })`Clock`;
    case "alert-triangle":
      return gt({ context: "thread status icon name" })`Warning`;
    case "flask":
      return gt({ context: "thread status icon name" })`Test`;
    case "wrench":
      return gt({ context: "thread status icon name" })`Build`;
    case "star":
      return gt({ context: "thread status icon name" })`Star`;
    case "tag":
      return gt({ context: "thread status icon name" })`Tag`;
  }
}

function toneLabel(tone: ThreadDeliveryStatusTone, gt: ReturnType<typeof useGT>): string {
  switch (tone) {
    case "amber":
      return gt({ context: "status color name" })`Amber`;
    case "blue":
      return gt({ context: "status color name" })`Blue`;
    case "purple":
      return gt({ context: "status color name" })`Purple`;
    case "green":
      return gt({ context: "status color name" })`Green`;
    case "red":
      return gt({ context: "status color name" })`Red`;
    case "gray":
      return gt({ context: "status color name" })`Gray`;
  }
}

function StatusRuleIconPicker(props: {
  readonly icon: ThreadDeliveryStatusIcon;
  readonly tone: ThreadDeliveryStatusTone;
  readonly onIconChange: (icon: ThreadDeliveryStatusIcon) => void;
  readonly onToneChange: (tone: ThreadDeliveryStatusTone) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"builtin" | "emoji">(props.icon.kind);
  const [emojiInput, setEmojiInput] = useState(
    props.icon.kind === "emoji" ? props.icon.emoji : "✨",
  );
  const toneClass = THREAD_DELIVERY_STATUS_ICON_TONE_CLASS[props.tone];

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) {
          setMode(props.icon.kind);
          if (props.icon.kind === "emoji") {
            setEmojiInput(props.icon.emoji);
          }
        }
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={gt`Choose icon and color`}
          />
        }
      >
        <ThreadDeliveryStatusIconGlyph
          icon={props.icon}
          className={cn("size-4", props.icon.kind === "builtin" && toneClass)}
        />
      </PopoverTrigger>
      <PopoverPopup align="start" width="sm" padding="compact">
        <div className="space-y-3 p-1">
          <ToggleGroup
            variant="segmented"
            size="xs"
            className="w-full *:flex-1"
            value={[mode]}
            onValueChange={(values) => {
              const picked = values[0];
              if (picked === "builtin" || picked === "emoji") {
                setMode(picked);
              }
            }}
          >
            <Toggle value="builtin">
              <T>Icons</T>
            </Toggle>
            <Toggle value="emoji">
              <T>Emoji</T>
            </Toggle>
          </ToggleGroup>

          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              <T>Color</T>
            </span>
            <div className="flex items-center gap-1" role="radiogroup" aria-label={gt`Label color`}>
              {THREAD_DELIVERY_STATUS_TONES.map((tone) => (
                <button
                  key={tone}
                  type="button"
                  role="radio"
                  aria-checked={props.tone === tone}
                  aria-label={toneLabel(tone, gt)}
                  onClick={() => props.onToneChange(tone)}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span
                    className={cn(
                      "size-3.5 rounded-full",
                      TONE_SWATCH_CLASS[tone],
                      props.tone === tone &&
                        "ring-2 ring-foreground/80 ring-offset-2 ring-offset-popover",
                    )}
                  />
                </button>
              ))}
            </div>
          </div>

          {mode === "builtin" ? (
            <div className="grid grid-cols-7 gap-1">
              {THREAD_DELIVERY_STATUS_BUILTIN_ICONS.map((iconName) => {
                const selected = props.icon.kind === "builtin" && props.icon.name === iconName;
                return (
                  <button
                    key={iconName}
                    type="button"
                    aria-label={builtinIconLabel(iconName, gt)}
                    aria-pressed={selected}
                    onClick={() => {
                      props.onIconChange({ kind: "builtin", name: iconName });
                      setOpen(false);
                    }}
                    className={cn(
                      "flex size-7 cursor-pointer items-center justify-center rounded-md outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selected
                        ? cn("bg-accent ring-1 ring-inset ring-border", toneClass)
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <ThreadDeliveryStatusBuiltinGlyph name={iconName} className="size-4" />
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="space-y-2.5">
              <Input
                size="sm"
                value={emojiInput}
                aria-label={gt`Custom emoji`}
                placeholder={gt`Type or paste any emoji`}
                onChange={(event) => {
                  const raw = event.currentTarget.value;
                  setEmojiInput(raw);
                  const parsed = firstEmoji(raw);
                  if (parsed) {
                    props.onIconChange({ kind: "emoji", emoji: parsed });
                  }
                }}
              />
              <div className="grid grid-cols-6 gap-1">
                {STATUS_EMOJIS.map((emoji) => {
                  const selected = props.icon.kind === "emoji" && props.icon.emoji === emoji;
                  return (
                    <button
                      key={emoji}
                      type="button"
                      aria-label={emoji}
                      aria-pressed={selected}
                      onClick={() => {
                        setEmojiInput(emoji);
                        props.onIconChange({ kind: "emoji", emoji });
                        setOpen(false);
                      }}
                      className={cn(
                        "flex size-8 cursor-pointer items-center justify-center rounded-md text-base leading-none outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        selected && "bg-accent ring-1 ring-inset ring-border",
                      )}
                    >
                      {emoji}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function ThreadDeliveryStatusRulesSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["threadDeliveryStatusRules"]);
  const saved = settings.threadDeliveryStatusRules;

  const [savedSource, setSavedSource] = useState<ReadonlyArray<ThreadDeliveryStatusRule> | null>(
    saved,
  );
  const [drafts, setDrafts] = useState<ReadonlyArray<DraftRule>>(() => toDraftRules(saved));

  if (savedSource === null || !threadDeliveryStatusRulesEqual(savedSource, saved)) {
    setSavedSource(saved);
    setDrafts(toDraftRules(saved));
  }

  const commitIfValid = (nextDrafts: ReadonlyArray<DraftRule>) => {
    const valid = toValidRules(nextDrafts);
    if (valid === null) return;
    if (!mixed && threadDeliveryStatusRulesEqual(valid, saved)) return;
    setSavedSource(valid);
    updateSettings(
      { threadDeliveryStatusRules: valid },
      {
        onFailed: () => {
          setSavedSource(null);
        },
      },
    );
  };

  const updateDraft = (
    index: number,
    updater: (draft: DraftRule) => DraftRule,
    commitNow: boolean,
  ) => {
    const nextDrafts = drafts.map((draft, candidate) =>
      candidate === index ? updater(draft) : draft,
    );
    setDrafts(nextDrafts);
    if (commitNow) commitIfValid(nextDrafts);
  };

  const moveDraft = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= drafts.length) return;
    const nextDrafts = [...drafts];
    const [moved] = nextDrafts.splice(index, 1);
    if (!moved) return;
    nextDrafts.splice(target, 0, moved);
    setDrafts(nextDrafts);
    commitIfValid(nextDrafts);
  };

  const removeDraft = (index: number) => {
    const nextDrafts = drafts.filter((_, candidate) => candidate !== index);
    setDrafts(nextDrafts);
    commitIfValid(nextDrafts);
  };

  const addDraft = () => {
    if (drafts.length >= MAX_THREAD_DELIVERY_STATUS_RULES) return;
    const id = createRuleId(drafts);
    const nextDrafts: ReadonlyArray<DraftRule> = [
      ...drafts,
      {
        key: id,
        id,
        label: "",
        condition: "",
        icon: { kind: "emoji", emoji: "✨" },
        tone: "blue",
        persistAcrossTurns: false,
        enabled: true,
      },
    ];
    setDrafts(nextDrafts);
  };

  const isDefault =
    !mixed && threadDeliveryStatusRulesEqual(saved, DEFAULT_THREAD_DELIVERY_STATUS_RULES);
  const hasIncompleteDraft = drafts.some(
    (draft) => draft.label.trim().length === 0 || draft.condition.trim().length === 0,
  );

  return (
    <SettingsRow
      serverScoped
      settingKeys={["threadDeliveryStatusRules"]}
      {...searchableSetting("thread-delivery-status-rules")}
      description={
        mixed
          ? gt`The selected targets use different message status rules.`
          : gt`Classify each thread's latest message with the text generation model to show icons in the sidebar and labels below the chat.`
      }
      resetAction={
        isDefault ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset message status rules to default`}
            onClick={() => {
              const defaults = toDraftRules(DEFAULT_THREAD_DELIVERY_STATUS_RULES);
              setDrafts(defaults);
              commitIfValid(defaults);
            }}
          />
        )
      }
    >
      <div className="mt-3 max-w-2xl space-y-2.5 pb-3.5">
        {drafts.map((draft, index) => {
          const previewLabel = draft.label.trim()
            ? resolveThreadDeliveryStatusLabel({ id: draft.id, label: draft.label.trim() }, gt)
            : gt`Preview`;
          const badgeProps = threadDeliveryStatusBadgeProps(draft.tone);
          const missingLabel = draft.label.trim().length === 0;
          const missingCondition = draft.condition.trim().length === 0;
          return (
            <div
              key={draft.key}
              data-testid={`thread-status-rule-${draft.id}`}
              className={cn(
                "space-y-2.5 rounded-lg border border-border/70 bg-card/40 p-3 transition-opacity",
                !draft.enabled && "opacity-65",
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <StatusRuleIconPicker
                  icon={draft.icon}
                  tone={draft.tone}
                  onIconChange={(icon) => updateDraft(index, (item) => ({ ...item, icon }), true)}
                  onToneChange={(tone) => updateDraft(index, (item) => ({ ...item, tone }), true)}
                />
                <div className="min-w-36 flex-1">
                  <Input
                    size="sm"
                    value={draft.label}
                    maxLength={MAX_THREAD_DELIVERY_STATUS_LABEL_LENGTH}
                    aria-label={gt`Status label`}
                    aria-invalid={missingLabel || undefined}
                    placeholder={gt`Label (e.g. QA needed)`}
                    onChange={(event) =>
                      updateDraft(index, (item) => ({ ...item, label: event.target.value }), false)
                    }
                    onBlur={() => commitIfValid(drafts)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                        event.currentTarget.blur();
                      }
                    }}
                  />
                </div>
                <Badge size="sm" variant={badgeProps.variant} style={badgeProps.style}>
                  <ThreadDeliveryStatusIconGlyph icon={draft.icon} />
                  <span>{previewLabel}</span>
                </Badge>
                <div className="ml-auto flex items-center gap-1">
                  <Switch
                    size="sm"
                    checked={draft.enabled}
                    aria-label={gt`Enable status rule`}
                    onCheckedChange={(enabled) =>
                      updateDraft(index, (item) => ({ ...item, enabled }), true)
                    }
                  />
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === 0}
                    aria-label={gt`Move rule up`}
                    onClick={() => moveDraft(index, -1)}
                  >
                    <ArrowUpIcon aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-muted"
                    disabled={index === drafts.length - 1}
                    aria-label={gt`Move rule down`}
                    onClick={() => moveDraft(index, 1)}
                  >
                    <ArrowDownIcon aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt`Delete rule`}
                    onClick={() => removeDraft(index)}
                  >
                    <Trash2Icon aria-hidden />
                  </Button>
                </div>
              </div>

              <Textarea
                size="sm"
                rows={2}
                dir="auto"
                value={draft.condition}
                maxLength={MAX_THREAD_DELIVERY_STATUS_CONDITION_LENGTH}
                aria-label={gt`Classification condition`}
                aria-invalid={missingCondition || undefined}
                placeholder={gt`Describe in plain language when the latest message matches this status...`}
                onChange={(event) =>
                  updateDraft(index, (item) => ({ ...item, condition: event.target.value }), false)
                }
                onBlur={() => commitIfValid(drafts)}
              />

              <div className="flex items-center justify-between gap-2 pt-0.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none">
                  <Switch
                    size="sm"
                    checked={draft.persistAcrossTurns}
                    onCheckedChange={(persistAcrossTurns) =>
                      updateDraft(index, (item) => ({ ...item, persistAcrossTurns }), true)
                    }
                  />
                  <span>
                    <T>Keep across later turns until undone or replaced</T>
                  </span>
                </label>
                {missingLabel || missingCondition ? (
                  <span className="text-xs text-destructive-foreground">
                    <T>Enter both a label and a condition to save.</T>
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={drafts.length >= MAX_THREAD_DELIVERY_STATUS_RULES}
            onClick={addDraft}
          >
            <PlusIcon aria-hidden />
            <T>Add status rule</T>
          </Button>
          {hasIncompleteDraft ? (
            <span className="text-xs text-muted-foreground">
              <T>Fill in incomplete rules to save changes.</T>
            </span>
          ) : null}
        </div>
      </div>
    </SettingsRow>
  );
}
