import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupBots } from "@t3tools/client-runtime/state/thread-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ClockIcon } from "lucide-react";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useRightPanelStore } from "~/rightPanelStore";
import { useQuietThreadShells } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { requestCustomSnooze } from "../CustomSnoozeDialog";
import { PULL_REQUEST_STATE_PRESENTATION } from "../pullRequest/pullRequestIcons";
import { pickSnoozePreset, resolveSnoozePresets } from "../Sidebar.snooze";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { type BotNeed, buildBotsSpace } from "./botSpace";

/** What the user can do with a Needs-you item, shared by the sidebar and the Bot's chat. */
export function useNeedActions() {
  const navigate = useNavigate();
  const { settleThread, snoozeThread } = useThreadActions();
  const openThread = (threadRef: ScopedThreadRef) =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  return {
    /** A pull request opens in its session's right panel; anything else opens its thread. */
    open: (need: BotNeed) => {
      if (need.kind === "pr") {
        const ref = scopeThreadRef(need.thread.environmentId, need.thread.id);
        useRightPanelStore.getState().openPullRequest(ref, {
          environmentId: need.thread.environmentId,
          projectId: need.thread.projectId,
          repository: need.link.repository,
          number: need.link.number,
          url: need.link.url,
        });
        return openThread(ref);
      }
      openThread(scopeThreadRef(need.thread.environmentId, need.thread.id));
    },
    snooze: (need: BotNeed, until: string) => {
      void snoozeThread(scopeThreadRef(need.thread.environmentId, need.thread.id), until);
    },
    /** A session is settled, the same as in the thread list. */
    settle: (need: BotNeed) => {
      void settleThread(scopeThreadRef(need.thread.environmentId, need.thread.id));
    },
  };
}

function SnoozeMenu(props: { need: BotNeed; onSnooze: (until: string) => void }) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [open, setOpen] = useState(false);
  const environmentId = props.need.bot.environmentId;
  const presets = open
    ? // oxlint-disable-next-line react/purity -- presets are read only while the menu is open, so each opening reads a fresh time
      resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages)
    : [];
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={<Button type="button" size="xs" variant="ghost-muted" aria-label={gt`Snooze`} />}
      >
        <ClockIcon aria-hidden />
        <T>Snooze</T>
      </MenuTrigger>
      <MenuPopup side="bottom" align="end">
        {presets.map((preset) => (
          <MenuItem
            key={preset.id}
            onClick={() => {
              const picked = pickSnoozePreset(presets, preset.id, timestampFormat, environmentId);
              if (picked) props.onSnooze(picked.snoozedUntil);
            }}
          >
            {preset.label}
            <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
          </MenuItem>
        ))}
        {presets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem
          onClick={async () => {
            const choice = await requestCustomSnooze();
            if (choice) props.onSnooze(choice.snoozedUntil);
          }}
        >
          <T>Custom…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/** One ask, shaped like T3's other request cards. */
function NeedCard(props: { need: BotNeed; actions: ReturnType<typeof useNeedActions> }) {
  const gt = useGT();
  const { need, actions } = props;
  const pr = PULL_REQUEST_STATE_PRESENTATION.open;
  return (
    <section
      aria-label={need.title}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <p className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
          {need.kind === "pr" ? (
            <pr.Icon aria-hidden className={`size-3.5 shrink-0 ${pr.toneClassName}`} />
          ) : null}
          <span className="truncate">{need.title}</span>
        </p>
        <p className="text-sm text-muted-foreground">
          {need.kind === "pr"
            ? gt`#${{ number: need.link.number }} · ${{ detail: need.detail }}`
            : need.detail || need.thread.title}
        </p>
      </div>
      <div className="flex min-w-0 items-center justify-end gap-2">
        {need.kind === "ask" && need.thread.id === need.bot.id ? null : (
          <>
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => actions.settle(need)}
            >
              <T>Settle</T>
            </Button>
            <SnoozeMenu need={need} onSnooze={(until) => actions.snooze(need, until)} />
            <Button type="button" size="xs" onClick={() => actions.open(need)}>
              {need.kind === "pr" ? gt`Review` : gt`Open`}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}

const SHOWN = 2;

/**
 * Labs Bots space: what this Bot's work needs from the user, as request cards above the composer.
 * The Bot's own questions are left to the composer, which already asks them.
 */
export function BotNeedsCards(props: { botThreadRef: ScopedThreadRef }) {
  const gt = useGT();
  const actions = useNeedActions();
  const threads = useQuietThreadShells();
  const [expanded, setExpanded] = useState(false);
  const groups = groupBots(threads);
  const bots = groups.bots.filter(
    (bot) =>
      bot.environmentId === props.botThreadRef.environmentId &&
      bot.id === props.botThreadRef.threadId,
  );
  const needs = buildBotsSpace({
    bots,
    groups,
    // oxlint-disable-next-line react/purity -- a snooze ends with time; each render reads the clock again
    now: new Date().toISOString(),
  }).needs.filter((need) => !(need.kind === "ask" && need.thread.id === need.bot.id));
  if (needs.length === 0) return null;
  const shown = expanded ? needs : needs.slice(0, SHOWN);
  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto">
      {shown.map((need) => (
        <NeedCard key={need.key} need={need} actions={actions} />
      ))}
      {needs.length > SHOWN ? (
        <Button
          type="button"
          size="xs"
          variant="ghost-muted"
          className="self-start"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? gt`Show less` : gt`${{ count: needs.length - SHOWN }} more`}
        </Button>
      ) : null}
    </div>
  );
}
