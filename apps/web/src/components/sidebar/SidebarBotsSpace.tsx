import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { T, useGT } from "gt-react";
import { BotIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { BotAvatar } from "../bot/BotAvatar";
import { useNeedActions } from "../bots/BotNeeds";
import { type BotNeed, botKeyOf, type SidebarMode } from "../bots/botSpace";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { type BotBlockProps, SidebarBotBlock } from "./SidebarBotBlock";
import { ProjectScopeRowIcon, SidebarHeaderIconButton } from "./SidebarThreadHeader";

const ROW =
  "flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-2.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function Avatar(props: { bot: EnvironmentThreadShell; size: number }) {
  return (
    <BotAvatar
      threadId={props.bot.id}
      choice={props.bot.botConfig?.avatar}
      state="idle"
      size={props.size}
    />
  );
}

/** Switches the sidebar between the thread list and the Bots space. */
export function SidebarModeToggle(props: {
  mode: SidebarMode;
  onModeChange: (mode: SidebarMode) => void;
}) {
  const gt = useGT();
  return (
    <ToggleGroup
      aria-label={gt`Sidebar`}
      className="mb-1 w-full *:flex-1"
      value={[props.mode]}
      onValueChange={(next) => {
        const value = next[0];
        if (value === "threads" || value === "bots") props.onModeChange(value);
      }}
    >
      <Toggle value="threads">
        <T>Threads</T>
      </Toggle>
      <Toggle value="bots">
        <T>Bots</T>
      </Toggle>
    </ToggleGroup>
  );
}

const ALL = "all";

/** The thread list's project scope, for Bots: none picked shows all, shift-click adds one. */
export function BotScopeCombobox(props: {
  bots: ReadonlyArray<EnvironmentThreadShell>;
  keys: ReadonlyArray<string>;
  onSet: (keys: ReadonlyArray<string>) => void;
  onToggle: (key: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const items = [
    { value: ALL, label: gt`All Bots` },
    ...props.bots.map((bot) => ({ value: botKeyOf(bot), label: bot.title })),
  ];
  const needle = query.trim().toLowerCase();
  const filtered = items.filter(
    (item) => needle === "" || item.label.toLowerCase().includes(needle),
  );
  const picked = props.bots.filter((bot) => props.keys.includes(botKeyOf(bot)));
  const botByKey = new Map(props.bots.map((bot) => [botKeyOf(bot), bot] as const));
  return (
    <Combobox
      items={items}
      filteredItems={filtered}
      autoHighlight
      itemToStringLabel={(item) => item.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
      value={items.find((item) => item.value === (props.keys[0] ?? ALL)) ?? items[0]!}
      onValueChange={(item, details) => {
        if (!item) return;
        if (item.value === ALL) props.onSet([]);
        else if (details.event instanceof MouseEvent && details.event.shiftKey) {
          details.cancel();
          props.onToggle(item.value);
        } else props.onSet([item.value]);
      }}
    >
      <ComboboxTrigger
        render={
          <SidebarHeaderIconButton
            label={
              picked.length > 0
                ? gt`Bots: ${{ bots: picked.map((bot) => bot.title).join(", ") }}`
                : gt`Bots`
            }
          />
        }
      >
        {picked.length > 1 ? (
          <span className="flex shrink-0">
            {picked.slice(0, 2).map((bot, index) => (
              <span
                key={bot.id}
                className={index === 0 ? "flex" : "-ml-1 flex rounded-full ring-2 ring-sidebar"}
              >
                <Avatar bot={bot} size={14} />
              </span>
            ))}
          </span>
        ) : picked[0] ? (
          <Avatar bot={picked[0]} size={16} />
        ) : (
          <BotIcon className="size-4" />
        )}
      </ComboboxTrigger>
      <ComboboxPopup
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={gt`Search Bots`}
          placeholder={gt`Search Bots...`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <ComboboxEmpty>
          <T>No matching Bots.</T>
        </ComboboxEmpty>
        <ComboboxList aria-multiselectable>
          {(item: (typeof items)[number]) => {
            const bot = botByKey.get(item.value) ?? null;
            const isSelected = bot ? props.keys.includes(item.value) : props.keys.length === 0;
            return (
              <ComboboxItem
                key={item.value}
                hideIndicator
                value={item}
                aria-selected={isSelected}
                data-selected={undefined}
              >
                <ProjectScopeRowIcon isSelected={isSelected}>
                  {bot ? <Avatar bot={bot} size={16} /> : <BotIcon className="size-4 shrink-0" />}
                </ProjectScopeRowIcon>
                <span className="min-w-0 truncate text-sm">{item.label}</span>
                <span className="ml-auto size-7 shrink-0 sm:size-6" />
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

function NeedRow(props: { need: BotNeed; onOpen: (need: BotNeed) => void }) {
  const { need } = props;
  const pr = PULL_REQUEST_STATE_PRESENTATION.open;
  return (
    <li>
      <button
        type="button"
        onClick={() => props.onOpen(need)}
        className={cn(ROW, "text-sidebar-foreground hover:bg-sidebar-row-hover")}
      >
        <Avatar bot={need.bot} size={14} />
        <span className="min-w-0 flex-1 truncate">{need.title}</span>
        {need.kind === "pr" ? (
          <span
            className={cn(
              "flex shrink-0 items-center gap-0.5 text-2xs tabular-nums",
              pr.toneClassName,
            )}
          >
            <pr.Icon aria-hidden className="size-3" />#{need.link.number}
          </span>
        ) : null}
      </button>
    </li>
  );
}

/** The Bots space above its sessions: the Bots, then what needs the user. */
export function SidebarBotsSpaceTop(props: BotBlockProps & { needs: ReadonlyArray<BotNeed> }) {
  const gt = useGT();
  const actions = useNeedActions();
  const [open, setOpen] = useState(true);
  return (
    <div className="flex flex-col">
      <SidebarBotBlock {...props} />
      <section aria-label={gt`Needs you`}>
        <ul className="flex flex-col">
          <SectionHeader
            label={gt`Needs you`}
            count={props.needs.length}
            open={open}
            onToggle={() => setOpen(!open)}
          />
        </ul>
        {!open ? null : props.needs.length === 0 ? (
          <p className="px-2.5 pb-1 text-xs text-sidebar-muted-foreground">
            <T>Nothing right now.</T>
          </p>
        ) : (
          <ul className="flex flex-col gap-px">
            {props.needs.map((need) => (
              <NeedRow key={need.key} need={need} onOpen={actions.open} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function SectionHeader(props: {
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <li className="mx-0.5 h-8 list-none">
      <CollapsibleSectionHeader
        expanded={props.open}
        onClick={props.onToggle}
        accessory={<span className="font-normal tabular-nums">{props.count}</span>}
      >
        {props.label}
      </CollapsibleSectionHeader>
    </li>
  );
}

/**
 * The Bots space's sessions as the thread list's own rows, in one list across Bots; each row's
 * project icon carries its Bot. Snoozed and settled sessions fold away.
 */
export function botsSessionItems(input: {
  sessions: ReadonlyArray<EnvironmentThreadShell>;
  snoozed: ReadonlyArray<EnvironmentThreadShell>;
  settled: ReadonlyArray<EnvironmentThreadShell>;
  folds: { readonly sessions: boolean; readonly snoozed: boolean; readonly settled: boolean };
  labels: {
    readonly sessions: string;
    readonly snoozed: string;
    readonly settled: string;
    readonly empty: string;
  };
  onToggleFold: (fold: "sessions" | "snoozed" | "settled") => void;
  renderRow: (
    thread: EnvironmentThreadShell,
    section: "active" | "snoozed" | "settled",
  ) => ReactNode;
}): ReactNode[] {
  const items: ReactNode[] = [
    <SectionHeader
      key="fold:sessions"
      label={input.labels.sessions}
      count={input.sessions.length}
      open={input.folds.sessions}
      onToggle={() => input.onToggleFold("sessions")}
    />,
  ];
  if (input.folds.sessions) {
    if (input.sessions.length === 0) {
      items.push(
        <li
          key="bots-empty"
          className="list-none px-2.5 pb-1 text-xs text-sidebar-muted-foreground"
        >
          {input.labels.empty}
        </li>,
      );
    }
    for (const thread of input.sessions) items.push(input.renderRow(thread, "active"));
  }
  for (const fold of ["snoozed", "settled"] as const) {
    const threads = input[fold];
    if (threads.length === 0) continue;
    items.push(
      <SectionHeader
        key={`fold:${fold}`}
        label={input.labels[fold]}
        count={threads.length}
        open={input.folds[fold]}
        onToggle={() => input.onToggleFold(fold)}
      />,
    );
    if (input.folds[fold]) {
      for (const thread of threads) items.push(input.renderRow(thread, fold));
    }
  }
  return items;
}
