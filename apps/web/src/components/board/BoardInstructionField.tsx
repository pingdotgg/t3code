import type {
  ProviderDriverKind,
  ServerProviderSkill,
  ServerProviderSlashCommand,
} from "@t3tools/contracts";
import {
  getProviderSkillsForSlashMenu,
  getProviderSlashCommandsForSlashMenu,
} from "@t3tools/client-runtime/providerSkills";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { useGT } from "gt-react";
import { useId, useRef, useState } from "react";

import {
  ComposerCommandMenu,
  type ComposerCommandItem,
} from "~/components/chat/ComposerCommandMenu";
import {
  searchSlashCommandItems,
  slashCommandItemsForPromptPosition,
} from "~/components/chat/composerSlashCommandSearch";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "~/components/ComposerPromptEditorTiptap";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "~/components/composerContextPresentation";
import {
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  extendReplacementRangeForTrailingSpace,
  replaceTextRange,
} from "~/composer-logic";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { searchProviderSkills } from "~/providerSkillSearch";

function noop() {}

/** The stage instruction, edited with the chat composer's editor, skill chips and `/` and `$` menus. */
export function BoardInstructionField(props: {
  readonly value: string;
  readonly provider: ProviderDriverKind | undefined;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly loading: boolean;
  readonly ariaLabel: string;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const listId = useId();
  const { resolvedTheme } = useTheme();
  const showSkillsInSlashMenu = useClientSettings((settings) => settings.showSkillsInSlashMenu);
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const [cursor, setCursor] = useState(props.value.length);
  const [expandedCursor, setExpandedCursor] = useState(props.value.length);
  const [focused, setFocused] = useState(false);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);

  const provider = props.provider;
  const trigger =
    !focused || provider === undefined || dismissedAt === expandedCursor
      ? null
      : detectComposerTrigger(props.value, expandedCursor);
  const items: ComposerCommandItem[] =
    trigger === null || provider === undefined
      ? []
      : trigger.kind === "slash-command"
        ? searchSlashCommandItems(
            slashCommandItemsForPromptPosition(
              [
                ...getProviderSlashCommandsForSlashMenu(props.slashCommands, props.skills).map(
                  (command) => ({
                    id: `provider-slash-command:${command.name}`,
                    type: "provider-slash-command" as const,
                    provider,
                    command,
                    label: `/${command.name}`,
                    description:
                      command.description ?? command.input?.hint ?? gt`Run provider command`,
                  }),
                ),
                ...getProviderSkillsForSlashMenu(props.skills, showSkillsInSlashMenu).map(
                  (skill) => ({
                    id: `skill:${skill.name}`,
                    type: "skill" as const,
                    provider,
                    skill,
                    label: `/skill:${skill.name}`,
                    description:
                      skill.shortDescription ??
                      skill.description ??
                      (skill.scope ? gt`${{ scope: skill.scope }} skill` : ""),
                  }),
                ),
              ],
              trigger.rangeStart === 0,
            ),
            trigger.query.trim().toLowerCase(),
          )
        : trigger.kind === "skill"
          ? searchProviderSkills(props.skills, trigger.query).map((skill) => ({
              id: `skill:${skill.name}`,
              type: "skill" as const,
              provider,
              skill,
              label: formatProviderSkillDisplayName(skill),
              description:
                skill.shortDescription ??
                skill.description ??
                (skill.scope ? gt`${{ scope: skill.scope }} skill` : gt`Run provider skill`),
            }))
          : [];
  const open =
    trigger !== null &&
    (trigger.kind === "slash-command" || trigger.kind === "skill") &&
    (items.length > 0 || props.loading);
  const active = items.find((item) => item.id === highlightedId) ?? items[0];

  const choose = (item: ComposerCommandItem) => {
    if (trigger === null) return;
    const replacement =
      item.type === "skill"
        ? `$${item.skill.name} `
        : item.type === "provider-slash-command"
          ? `/${item.command.name} `
          : null;
    if (replacement === null) return;
    const next = replaceTextRange(
      props.value,
      trigger.rangeStart,
      extendReplacementRangeForTrailingSpace(props.value, trigger.rangeEnd, replacement),
      replacement,
    );
    const nextCursor = collapseExpandedComposerCursor(next.text, next.cursor);
    props.onChange(next.text);
    setCursor(nextCursor);
    setExpandedCursor(next.cursor);
    setHighlightedId(null);
    requestAnimationFrame(() => editorRef.current?.focusAt(nextCursor));
  };

  const onCommandKey = (key: string, event: KeyboardEvent) => {
    if (!open || event.isComposing) return false;
    if (key === "Escape") {
      setDismissedAt(expandedCursor);
      return true;
    }
    if (active === undefined) return false;
    if (key === "ArrowDown" || key === "ArrowUp") {
      const index = items.indexOf(active);
      const step = key === "ArrowDown" ? 1 : -1;
      setHighlightedId(items[(index + step + items.length) % items.length]!.id);
      return true;
    }
    if (key === "Enter" || key === "Tab") {
      choose(active);
      return true;
    }
    return false;
  };

  return (
    <div
      className="relative"
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <div className="rounded-lg border border-input bg-background px-3 py-1.5 text-sm focus-within:border-ring">
        <ComposerPromptEditorTiptap
          ariaLabel={props.ariaLabel}
          editorRef={editorRef}
          value={props.value}
          cursor={cursor}
          contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
          skills={props.skills}
          disabled={false}
          placeholder=""
          suggestionListId={open ? listId : undefined}
          activeSuggestionId={open ? active?.id : undefined}
          className="max-h-64 min-h-14"
          onChange={(nextValue, nextCursor, nextExpandedCursor) => {
            props.onChange(nextValue);
            setCursor(nextCursor);
            setExpandedCursor(nextExpandedCursor);
            setHighlightedId(null);
          }}
          onCommandKeyDown={onCommandKey}
          onPaste={noop}
        />
      </div>
      {open ? (
        <div
          className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-xl bg-popover shadow-lg"
          onMouseDown={(event) => event.preventDefault()}
        >
          <ComposerCommandMenu
            listId={listId}
            items={items}
            resolvedTheme={resolvedTheme}
            isLoading={props.loading}
            triggerKind={trigger.kind}
            activeItemId={active?.id ?? null}
            onHighlightedItemChange={setHighlightedId}
            onSelect={choose}
          />
        </div>
      ) : null}
    </div>
  );
}
