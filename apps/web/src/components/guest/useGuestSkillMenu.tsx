import { useAtomValue } from "@effect/atom-react";
import type { GuestShareId } from "@t3tools/contracts/baseSchemas";
import { GUEST_SHARE_PARAM, GUEST_SKILLS_ROUTE, GuestSkills } from "@t3tools/contracts/guestShare";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { BlocksIcon } from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { detectComposerTrigger, extendReplacementRangeForTrailingSpace } from "~/composer-logic";
import { useTheme } from "~/hooks/useTheme";
import { searchProviderSkills } from "~/providerSkillSearch";
import {
  ComposerCommandMenu,
  composerSuggestionOptionId,
  type ComposerCommandItem,
} from "../chat/ComposerCommandMenu";
import { ComposerControl, ComposerControlIcon } from "../chat/ComposerControl";
import {
  createComposerMenuHighlight,
  useComposerMenuActiveItemId,
} from "../chat/composerMenuHighlight";

const decodeSkills = Schema.decodeUnknownSync(GuestSkills);
async function fetchGuestSkills(shareId: string, signal: AbortSignal) {
  const response = await fetch(
    `${GUEST_SKILLS_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}`,
    { signal },
  );
  if (!response.ok) throw new Error("Guest skills unavailable");
  return decodeSkills(await response.json());
}

const guestSkills = Atom.family((key: string | null) =>
  Atom.make(
    key === null
      ? Effect.succeed([])
      : Effect.tryPromise({
          try: (signal) => fetchGuestSkills(key.slice(0, key.indexOf("\0")), signal),
          catch: () => "unavailable" as const,
        }),
  ),
);

export function useGuestSkillMenu(
  formRef: React.RefObject<HTMLFormElement | null>,
  shareId: GuestShareId,
  provider: ProviderDriverKind | null,
  instanceId: string | null,
  maxLength: number,
  text: string,
  onChange: (text: string) => void,
) {
  const gt = useGT();
  const { resolvedTheme } = useTheme();
  const listId = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [highlight] = useState(createComposerMenuHighlight);
  const token = provider && cursor !== null ? detectComposerTrigger(text, cursor) : null;
  const trigger = token?.kind === "slash-command" || token?.kind === "skill" ? token : null;
  const result = useAtomValue(guestSkills(trigger ? `${shareId}\0${instanceId ?? ""}` : null));
  const skills = AsyncResult.isSuccess(result) ? result.value : [];
  const items =
    trigger && provider
      ? searchProviderSkills(
          skills.map((skill) => ({ ...skill, enabled: true })),
          trigger.kind === "slash-command" ? trigger.query.replace(/^skill:/i, "") : trigger.query,
        ).map((skill) => ({
          type: "skill" as const,
          id: `skill:${skill.name}`,
          provider,
          skill,
          label: formatProviderSkillDisplayName(skill),
          description: skill.displayName ? `$${skill.name}` : "",
        }))
      : [];
  const activeId = useComposerMenuActiveItemId(highlight, items, null);
  const active = items.find((item) => item.id === activeId);
  const updateCursor = (element: HTMLTextAreaElement) => {
    const next = element.selectionStart === element.selectionEnd ? element.selectionStart : null;
    if (next === cursor && element.value === text) return;
    setCursor(next);
    highlight.clear();
  };
  const replace = (start: number, end: number, replacement: string) => {
    const element = input.current;
    if (!element || text.length - (end - start) + replacement.length > maxLength) return;
    element.focus();
    element.setRangeText(replacement, start, end, "end");
    onChange(element.value);
    updateCursor(element);
  };
  const select = (item: ComposerCommandItem) => {
    if (!trigger || item.type !== "skill") return;
    const replacement = `$${item.skill.name} `;
    replace(
      trigger.rangeStart,
      extendReplacementRangeForTrailingSpace(text, trigger.rangeEnd, replacement),
      replacement,
    );
  };
  const handleKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      !trigger ||
      event.nativeEvent.isComposing ||
      event.shiftKey ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey
    )
      return false;
    if (event.key === "Escape") {
      setCursor(null);
    } else if (event.key === "Enter" || event.key === "Tab") {
      if (!active && !AsyncResult.isInitial(result)) return false;
      if (active && !event.repeat) select(active);
    } else if (active && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const offset = event.key === "ArrowDown" ? 1 : -1;
      highlight.setState({
        highlightedItemId:
          items[(items.indexOf(active) + offset + items.length) % items.length]!.id,
      });
    } else {
      return false;
    }
    event.preventDefault();
    return true;
  };
  return {
    handleKey,
    inputProps: {
      ref: input,
      onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => {
        onChange(event.currentTarget.value);
        updateCursor(event.currentTarget);
      },
      onSelect: (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
        if (cursor !== null) updateCursor(event.currentTarget);
      },
      onBlur: () => setCursor(null),
      "aria-autocomplete": provider ? ("list" as const) : undefined,
      "aria-controls": active ? listId : undefined,
      "aria-activedescendant": active ? composerSuggestionOptionId(listId, active.id) : undefined,
    },
    button: provider ? (
      <ComposerControl
        aria-label={gt`Skills`}
        title={gt`Skills`}
        onClick={() => {
          const element = input.current;
          if (!element) return;
          const { selectionStart, selectionEnd } = element;
          replace(
            selectionStart,
            selectionEnd,
            selectionStart && !/\s/.test(text[selectionStart - 1]!) ? " $" : "$",
          );
        }}
      >
        <ComposerControlIcon icon={BlocksIcon} />
      </ComposerControl>
    ) : null,
    menu: trigger ? (
      <div className="absolute inset-x-4 bottom-full z-10 mb-1 flex max-h-[40dvh] flex-col">
        <ComposerCommandMenu
          detached
          composerFormRef={formRef}
          onDismiss={() => setCursor(null)}
          listId={listId}
          items={items}
          resolvedTheme={resolvedTheme}
          isLoading={AsyncResult.isInitial(result)}
          triggerKind={trigger.kind}
          emptyStateText={
            AsyncResult.isFailure(result) ? gt`Something went wrong.` : gt`No matches.`
          }
          highlight={highlight}
          searchKey={null}
          onSelect={select}
        />
      </div>
    ) : null,
  };
}
