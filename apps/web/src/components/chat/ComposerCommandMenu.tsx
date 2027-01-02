import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import type { ComposerPathSearchTarget } from "@t3tools/client-runtime/state/threads";
import {
  resolveProviderSkillSourceKind,
  type ProviderSkillSourceKind,
} from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestContextMetadata } from "@t3tools/contracts/composerContext";
import type { CuaApplication } from "@t3tools/contracts/cua";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectEntry } from "@t3tools/contracts/project";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderSkill, ServerProviderSlashCommand } from "@t3tools/contracts/server";
import {
  BlocksIcon,
  FolderIcon,
  GlobeIcon,
  MessagesSquareIcon,
  MonitorIcon,
  PackageIcon,
  SettingsIcon,
  UserRoundIcon,
  type LucideIcon,
} from "lucide-react";
import { LegendList } from "@legendapp/list/react";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import {
  type ComponentProps,
  createContext,
  memo,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useStore } from "zustand";

import { type ComposerSlashCommand, type ComposerTriggerKind } from "../../composer-logic";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Command, CommandGroup, CommandItem, CommandList } from "../ui/command";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { PierreEntryIcon } from "./PierreEntryIcon";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { ComposerBanner } from "./ComposerBanner";
import {
  type ComposerMenuHighlight,
  resolveComposerMenuActiveItemId,
  useComposerMenuActiveItemId,
} from "./composerMenuHighlight";
import { resolvePullRequestState } from "../pullRequest/pullRequestPresentation";
import { NativeAppIcon } from "../NativeAppChip";

export type ComposerCommandItem =
  | {
      id: string;
      type: "path";
      path: string;
      pathKind: ProjectEntry["kind"];
      searchTarget: ComposerPathSearchTarget;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "slash-command";
      command: ComposerSlashCommand;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "provider-slash-command";
      provider: ProviderDriverKind;
      command: ServerProviderSlashCommand;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "skill";
      provider: ProviderDriverKind;
      skill: ServerProviderSkill;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "pull-request";
      pullRequest: PullRequestContextMetadata;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "thread";
      thread: ScopedThreadRef;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "environment";
      environmentId: EnvironmentId;
      machine: EnvironmentMachineKind;
      label: string;
      description: string;
    }
  | {
      id: string;
      type: "model";
      instanceId: ProviderInstanceId;
      model: string;
      driverKind: ProviderDriverKind;
      providerDisplayName: string;
      acpRegistryAgentId: string | undefined;
      acpRegistryIconUrl: string | undefined;
      label: string;
      description: string;
      modelSearchText: string;
    }
  | {
      id: string;
      type: "app";
      application: CuaApplication;
      environmentId: EnvironmentId;
      isBrowser: boolean;
      label: string;
      description: string;
    };

// Mounting every row only gets slow well past this; below it, plain rows cost less than a list.
const MAX_PLAIN_ROWS = 50;

/** Whether the highlighted row's description tooltip was closed. Only that row reads it. */
const DescriptionDismissedContext = createContext(false);

const HIDDEN_BY_MODAL = '[aria-hidden="true"], [inert]';

function isOwnFocusTarget(list: HTMLElement, listId: string, node: EventTarget | null) {
  return (
    node instanceof Element &&
    (list.contains(node) || node.closest(`[aria-controls="${CSS.escape(listId)}"]`) !== null)
  );
}

export const ComposerCommandMenu = memo(function ComposerCommandMenu(props: {
  listId: string;
  composerFormRef: RefObject<HTMLFormElement | null>;
  items: ComposerCommandItem[];
  resolvedTheme: "light" | "dark";
  isLoading: boolean;
  triggerKind: ComposerTriggerKind | null;
  emptyStateText?: string;
  highlight: ComposerMenuHighlight;
  searchKey: string | null;
  onSelect: (item: ComposerCommandItem) => void;
  onDismiss: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { highlight, searchKey } = props;
  const activeItemId = useComposerMenuActiveItemId(highlight, props.items, searchKey);
  const listRef = useRef<HTMLDivElement>(null);
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
  const highlightScrollTopRef = useRef<number | null>(null);
  const pointerHighlightedItemIdRef = useRef<string | null>(null);
  const previousActiveItemIdRef = useRef(activeItemId);
  const previousListIdRef = useRef<string | null>(null);
  // A dismissal ends with its highlight, so coming back to the row opens the tooltip again.
  const [dismissedItemId, setDismissedItemId] = useState<string | null>(null);
  if (dismissedItemId !== null && dismissedItemId !== activeItemId) setDismissedItemId(null);
  const setDescriptionDismissed = useStableCallback((dismissed: boolean) =>
    setDismissedItemId(dismissed ? activeItemId : null),
  );

  const setHighlightedItem = (itemId: string | null) =>
    highlight.setState({ highlightedItemId: itemId, highlightedSearchKey: searchKey });
  const onPointerHighlight = (itemId: string) => {
    pointerHighlightedItemIdRef.current = itemId;
    setHighlightedItem(itemId);
  };

  const onRowHighlighted = (itemId: string, row: HTMLElement) => {
    const pointerHighlightedItemId = pointerHighlightedItemIdRef.current;
    pointerHighlightedItemIdRef.current = null;
    if (pointerHighlightedItemId !== itemId) row.scrollIntoView({ block: "nearest" });
    highlightScrollTopRef.current =
      row.closest('[data-slot="scroll-area-viewport"]')?.scrollTop ?? null;
  };

  // Passive so the editor has published aria-controls for the new highlight in its own layout effect.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a highlight that arrives while focus is elsewhere keeps its tooltip closed
  useEffect(() => {
    const list = listRef.current;
    const arrived =
      previousActiveItemIdRef.current === null || previousListIdRef.current !== props.listId;
    previousActiveItemIdRef.current = activeItemId;
    previousListIdRef.current = props.listId;
    if (!arrived || !activeItemId || !list) return;
    if (!isOwnFocusTarget(list, props.listId, list.ownerDocument.activeElement)) {
      setDescriptionDismissed(true);
    }
  }, [activeItemId, props.listId, setDescriptionDismissed]);

  const onOutsidePointerDown = useEffectEvent((event: PointerEvent) => {
    const path = event.composedPath();
    const list = listRef.current;
    const composerForm = props.composerFormRef.current;
    if ((list && path.includes(list)) || (composerForm && path.includes(composerForm))) return;
    props.onDismiss();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the portaled tooltip on modal/focus loss and dismisses the drawer on outside pointer down
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const doc = list.ownerDocument;
    const isOwn = (node: EventTarget | null) => isOwnFocusTarget(list, props.listId, node);
    const ac = new AbortController();
    const onPointerDown = (event: PointerEvent) => onOutsidePointerDown(event);
    const onFocusIn = (event: FocusEvent) => {
      if (!isOwn(event.target) || list.closest(HIDDEN_BY_MODAL)) return;
      const vp = list.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (!vp || vp.scrollTop === highlightScrollTopRef.current) setDescriptionDismissed(false);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (isOwn(event.target) && !isOwn(event.relatedTarget)) setDescriptionDismissed(true);
    };
    const observer = new MutationObserver(() => {
      if (list.closest(HIDDEN_BY_MODAL)) setDescriptionDismissed(true);
    });
    observer.observe(doc.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-hidden", "inert"],
    });
    doc.addEventListener("pointerdown", onPointerDown, { capture: true, signal: ac.signal });
    doc.addEventListener("focusin", onFocusIn, { capture: true, signal: ac.signal });
    doc.addEventListener("focusout", onFocusOut, { capture: true, signal: ac.signal });
    return () => {
      observer.disconnect();
      ac.abort();
    };
  }, [props.listId, setDescriptionDismissed]);

  const virtualized = props.items.length > MAX_PLAIN_ROWS;
  const pinnedIndices = () =>
    [
      // aria-activedescendant names the highlighted row even when it is scrolled away.
      props.items.findIndex((item) => item.id === activeItemId),
      // Badges make skill rows taller. One measured skill row gives the list the height of the rest.
      props.items.findIndex((item) => item.type === "skill"),
    ].filter((index) => index >= 0);
  // Rows subscribe to the highlight themselves: a list row re-renders whenever this changes.
  const renderRow = ({ item, index }: { item: ComposerCommandItem; index: number }) => (
    <HighlightableMenuItem
      key={item.id}
      highlight={highlight}
      items={props.items}
      searchKey={searchKey}
      index={index}
      itemCount={props.items.length}
      optionId={composerSuggestionOptionId(props.listId, item.id)}
      item={item}
      triggerKind={props.triggerKind}
      resolvedTheme={props.resolvedTheme}
      onDescriptionDismissedChange={setDescriptionDismissed}
      onHighlighted={onRowHighlighted}
      onPointerHighlight={onPointerHighlight}
      onSelect={props.onSelect}
    />
  );

  return (
    <Command
      autoHighlight={false}
      mode="none"
      virtualized
      onItemHighlighted={(highlightedValue, { reason }) => {
        const itemId = typeof highlightedValue === "string" ? highlightedValue : null;
        if (reason === "pointer" && itemId !== null && itemId !== activeItemId) {
          onPointerHighlight(itemId);
          return;
        }
        pointerHighlightedItemIdRef.current = null;
        setHighlightedItem(itemId);
      }}
    >
      <ComposerBanner.Surface
        ref={listRef}
        className="flex min-h-0 w-full flex-col overflow-hidden pb-(--chat-composer-attachment-overlap) **:data-[slot=scroll-area-scrollbar]:data-[orientation=vertical]:my-4"
        data-composer-command-drawer="true"
        onScrollCapture={(event) => {
          // Keeping the highlighted row in view must not close the tooltip it just opened.
          if (
            event.target instanceof HTMLElement &&
            event.target.scrollTop === highlightScrollTopRef.current
          ) {
            return;
          }
          setDescriptionDismissed(true);
        }}
      >
        {props.items.length > 0 ? (
          <CommandList
            id={props.listId}
            aria-label={
              props.triggerKind ? m(LISTBOX_LABEL_BY_TRIGGER[props.triggerKind]) : undefined
            }
            className="min-h-0 scroll-pb-6"
            scrollAreaClassName="max-h-72"
          >
            <CommandGroup
              ref={
                virtualized
                  ? (node) =>
                      setScrollElement(
                        node?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null,
                      )
                  : undefined
              }
            >
              <DescriptionDismissedContext value={dismissedItemId !== null}>
                {virtualized ? (
                  <LegendList<ComposerCommandItem>
                    scrollElement={scrollElement}
                    data={props.items}
                    keyExtractor={(item) => item.id}
                    renderItem={renderRow}
                    extraData={renderRow}
                    getItemType={(item) => (item.type === "skill" ? "skill" : "other")}
                    estimatedItemSize={28}
                    alwaysRender={{ indices: pinnedIndices() }}
                  />
                ) : (
                  props.items.map((item, index) => renderRow({ item, index }))
                )}
              </DescriptionDismissedContext>
            </CommandGroup>
          </CommandList>
        ) : (
          <div className="px-5 pt-3.5 pb-7">
            <p className="text-secondary-label text-xs">
              {props.isLoading
                ? props.triggerKind === "skill" || props.triggerKind === "slash-command"
                  ? gt`Searching workspace skills...`
                  : props.triggerKind === "pull-request"
                    ? gt`Finding pull request...`
                    : gt`Searching workspace files...`
                : (props.emptyStateText ??
                  (props.triggerKind === "skill"
                    ? gt`No skills found. Try / to browse provider commands.`
                    : props.triggerKind === "path"
                      ? gt`No matching files or folders.`
                      : gt`No matching command.`))}
            </p>
          </div>
        )}
      </ComposerBanner.Surface>
    </Command>
  );
});

function HighlightableMenuItem({
  highlight,
  items,
  searchKey,
  ...row
}: Omit<ComponentProps<typeof ComposerCommandMenuItem>, "isActive"> & {
  highlight: ComposerMenuHighlight;
  items: ReadonlyArray<ComposerCommandItem>;
  searchKey: string | null;
}) {
  const isActive = useStore(
    highlight,
    (state) =>
      // Only the picked row or the first can be active, so the others skip searching the list.
      (row.index === 0 || state.highlightedItemId === row.item.id) &&
      resolveComposerMenuActiveItemId({ items, currentSearchKey: searchKey, ...state }) ===
        row.item.id,
  );
  return <ComposerCommandMenuItem {...row} isActive={isActive} />;
}

const ComposerCommandMenuItem = memo(function ComposerCommandMenuItem(props: {
  index: number;
  itemCount: number;
  optionId: string;
  item: ComposerCommandItem;
  triggerKind: ComposerTriggerKind | null;
  resolvedTheme: "light" | "dark";
  isActive: boolean;
  onDescriptionDismissedChange: (dismissed: boolean) => void;
  onHighlighted: (itemId: string, row: HTMLElement) => void;
  onPointerHighlight: (itemId: string) => void;
  onSelect: (item: ComposerCommandItem) => void;
}) {
  const m = useMessages();
  const skillSourceKind =
    props.item.type === "skill" ? resolveProviderSkillSourceKind(props.item.skill) : null;
  const isSlashSkill =
    props.triggerKind === "slash-command" && props.item.type === "skill" ? props.item.skill : null;
  const pullRequestPresentation =
    props.item.type === "pull-request" ? resolvePullRequestState(props.item.pullRequest, m) : null;
  const rowRef = useRef<HTMLDivElement>(null);
  const onHighlighted = useEffectEvent(props.onHighlighted);
  // The list can mount and highlight a far row in one commit, and only then measure and place it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the highlighted row's DOM node into view
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (props.isActive && row) queueMicrotask(() => onHighlighted(props.item.id, row));
  }, [props.isActive, props.item.id]);

  return (
    <CommandItem
      ref={rowRef}
      render={<div id={props.optionId} />}
      index={props.index}
      // A long list mounts only the rows near the viewport, so the browser cannot count the set itself.
      aria-posinset={props.index + 1}
      aria-setsize={props.itemCount}
      aria-selected={props.isActive}
      value={props.item.id}
      data-composer-item-id={props.item.id}
      active={props.isActive}
      onMouseMove={() => {
        if (!props.isActive) props.onPointerHighlight(props.item.id);
      }}
      onMouseEnter={() => {
        if (props.isActive) props.onDescriptionDismissedChange(false);
      }}
      onMouseLeave={() => {
        if (props.isActive) props.onDescriptionDismissedChange(true);
      }}
      onMouseDown={(event) => {
        event.preventDefault();
      }}
      onClick={() => {
        props.onSelect(props.item);
      }}
    >
      {props.item.type === "path" ? (
        <PierreEntryIcon
          pathValue={props.item.path}
          kind={props.item.pathKind}
          theme={props.resolvedTheme}
        />
      ) : null}
      {props.item.type === "thread" ? (
        <MessagesSquareIcon aria-hidden="true" className="size-4 shrink-0 text-secondary-label" />
      ) : null}
      {props.item.type === "environment" ? (
        <EnvironmentMachineIcon
          kind={props.item.machine}
          aria-hidden="true"
          className="size-4 shrink-0 text-secondary-label"
        />
      ) : null}
      {props.item.type === "app" ? (
        <NativeAppIcon
          app={props.item.application}
          environmentId={props.item.environmentId}
          fallback={
            props.item.isBrowser ? (
              <GlobeIcon className="size-4 text-secondary-label" />
            ) : (
              <MonitorIcon className="size-4 text-secondary-label" />
            )
          }
        />
      ) : null}
      {props.item.type === "model" ? (
        <ProviderInstanceIcon
          driverKind={props.item.driverKind}
          displayName={props.item.providerDisplayName}
          acpRegistryAgentId={props.item.acpRegistryAgentId}
          acpRegistryIconUrl={props.item.acpRegistryIconUrl}
          className="size-4 shrink-0"
          iconClassName="size-4"
        />
      ) : null}
      {pullRequestPresentation ? (
        <pullRequestPresentation.Icon
          role="img"
          aria-label={pullRequestPresentation.label}
          className={cn("size-4 shrink-0", pullRequestPresentation.toneClassName)}
        />
      ) : null}
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="min-w-0 max-w-[45%] shrink-0 truncate font-sans text-xs font-medium">
          {isSlashSkill ? (
            <>
              <span className="text-secondary-label">/skill:</span>
              {formatProviderSkillDisplayName(isSlashSkill)}
            </>
          ) : (
            props.item.label
          )}
        </span>
        <ItemDescription item={props.item} isActive={props.isActive} />
        {skillSourceKind ? (
          <SkillSourceBadge
            kind={skillSourceKind}
            showSkillSuffix={props.triggerKind === "skill"}
          />
        ) : null}
      </span>
    </CommandItem>
  );
});

/** Only the highlighted row can open a tooltip, so the others mount none once theirs has faded out. */
function ItemDescription({ item, isActive }: { item: ComposerCommandItem; isActive: boolean }) {
  // Read conditionally: a dismissal must not re-render the other rows.
  const dismissed = isActive && use(DescriptionDismissedContext);
  const descriptionRef = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);
  const [popupMounted, setPopupMounted] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the rendered description so only cut-off text gets a tooltip
  useLayoutEffect(() => {
    const description = descriptionRef.current;
    if (!isActive || !description) {
      // A tooltip that mounts already open skips its fade and slides in from the window's corner.
      setTruncated(false);
      return;
    }
    const measure = () => setTruncated(description.scrollWidth > description.clientWidth);
    measure();
    return observeResize(description, measure);
  }, [isActive]);

  const open = isActive && truncated && !dismissed;
  if (open && !popupMounted) setPopupMounted(true);

  const spanProps = {
    dir: item.type === "path" ? "ltr" : "auto",
    className: "min-w-0 flex-1 truncate text-left text-secondary-label text-xs",
  };
  if (!isActive && !popupMounted) return <span {...spanProps}>{item.description}</span>;
  return (
    <Tooltip
      open={open}
      onOpenChangeComplete={(opened) => {
        if (!opened) setPopupMounted(false);
      }}
    >
      <TooltipTrigger tabIndex={-1} render={<span ref={descriptionRef} {...spanProps} />}>
        {item.description}
      </TooltipTrigger>
      <TooltipPopup dir={item.type === "path" ? "ltr" : undefined}>{item.description}</TooltipPopup>
    </Tooltip>
  );
}

export function composerSuggestionOptionId(listId: string, itemId: string): string {
  // JSON escapes lone UTF-16 surrogates before URI encoding without losing identity.
  return `${listId}-${encodeURIComponent(JSON.stringify(itemId))}`;
}

const LISTBOX_LABEL_BY_TRIGGER: Record<ComposerTriggerKind, string> = {
  path: msg("Files and folders"),
  "pull-request": msg("Pull requests"),
  "slash-command": msg("Commands"),
  skill: msg("Skills"),
};

const SKILL_SOURCE_ICON_BY_KIND: Record<ProviderSkillSourceKind, LucideIcon> = {
  app: BlocksIcon,
  repo: FolderIcon,
  project: FolderIcon,
  personal: UserRoundIcon,
  system: SettingsIcon,
  other: PackageIcon,
};

const SKILL_SOURCE_LABEL_BY_KIND: Record<
  ProviderSkillSourceKind,
  { readonly label: string | Msg; readonly skillLabel: string }
> = {
  app: {
    label: msg({ context: "skill source badge" })`App`,
    skillLabel: msg("App Skill"),
  },
  repo: {
    label: msg({ context: "skill source badge" })`Repo`,
    skillLabel: msg("Repo Skill"),
  },
  project: {
    label: msg({ context: "skill source badge" })`Project`,
    skillLabel: msg("Project Skill"),
  },
  personal: {
    label: msg({ context: "skill source badge" })`Personal`,
    skillLabel: msg("Personal Skill"),
  },
  system: {
    label: msg({ context: "skill source badge" })`System`,
    skillLabel: msg("System Skill"),
  },
  other: {
    label: msg({ context: "skill source badge" })`Provider`,
    skillLabel: msg("Provider Skill"),
  },
};

function SkillSourceBadge(props: { kind: ProviderSkillSourceKind; showSkillSuffix: boolean }) {
  const m = useMessages();
  const Icon = SKILL_SOURCE_ICON_BY_KIND[props.kind];
  const labels = SKILL_SOURCE_LABEL_BY_KIND[props.kind];
  return (
    <Badge className="ms-auto" variant="secondary">
      <Icon aria-hidden="true" className="text-current" />
      {m(props.showSkillSuffix ? labels.skillLabel : labels.label)}
    </Badge>
  );
}
