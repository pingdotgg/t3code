import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { managedRelaySessionAtom } from "@t3tools/client-runtime/relay";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  HANDOFF_ACTION_LABELS,
  HANDOFF_ACTION_STATUS,
  HANDOFF_VIEWS,
  type HandoffAction,
  handoffActions,
  handoffFacts,
  HANDOFFS_EMPTY,
  type HandoffView,
} from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { CabriCodeHandoff } from "@t3tools/contracts/cabricodeCloud";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { InboxIcon } from "lucide-react";
import { useState } from "react";

import {
  deleteHandoff,
  handoffsAtom,
  newHandoffCountAtom,
  setHandoffStatus,
} from "~/cloud/cabricodeMultiplayer";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useServerConfigs } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

/** Conversations that teammates asked this person to look at. */
export function CabriCodeHandoffInbox() {
  const count = useAtomValue(newHandoffCountAtom);
  return count === null ? null : <HandoffInbox count={count} />;
}

function HandoffInbox({ count }: { readonly count: number }) {
  const gt = useGT();
  const m = useMessages();
  const [view, setView] = useState<HandoffView>("inbox");
  const label =
    count === 0
      ? gt`Handoffs`
      : gt`${plural(
          { count },
          { one: part`${{ count }} new handoff`, other: part`${{ count }} new handoffs` },
        )}`;
  return (
    <SidebarMenuItem className="min-w-0 *:max-w-full">
      <Popover>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={<SidebarMenuButton size="icon" type="button" aria-label={label} />}
            />
          }
          label={label}
        >
          <InboxIcon />
          {count > 0 ? (
            <span
              aria-hidden
              className="absolute right-1 top-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
            />
          ) : null}
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="start" padding="compact" width="lg">
          <div className="flex items-center justify-between gap-2">
            <PopoverTitle>
              <T>Handoffs</T>
            </PopoverTitle>
            <ToggleGroup
              size="xs"
              aria-label={gt`Which handoffs to show`}
              value={[view]}
              onValueChange={([next]) => {
                const chosen = HANDOFF_VIEWS.find((option) => option.view === next);
                if (chosen) setView(chosen.view);
              }}
            >
              {HANDOFF_VIEWS.map((option) => (
                <Toggle key={option.view} value={option.view}>
                  {m(option.label)}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>
          <HandoffList view={view} />
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}

function HandoffList({ view }: { readonly view: HandoffView }) {
  const m = useMessages();
  const result = useAtomValue(handoffsAtom(view));
  const reload = useAtomRefresh(handoffsAtom(view));
  const loaded = AsyncResult.getOrElse(result, () => null);
  if (loaded === null) {
    return AsyncResult.isFailure(result) && !result.waiting ? (
      <div className="mt-3 flex items-center justify-between gap-2 text-muted-foreground text-xs">
        <p role="alert">
          <T>Could not load handoffs.</T>
        </p>
        <Button size="xs" variant="outline" onClick={reload}>
          <T>Try again</T>
        </Button>
      </div>
    ) : (
      <p role="status" className="mt-3 text-muted-foreground text-xs">
        <T>Loading…</T>
      </p>
    );
  }
  if (loaded.items.length === 0) {
    return <p className="mt-3 text-muted-foreground text-xs">{m(HANDOFFS_EMPTY[view])}</p>;
  }
  return (
    <>
      <ul className="mt-2 max-h-96 divide-y divide-border/60 overflow-y-auto">
        {loaded.items.map((handoff) => (
          <HandoffItem key={handoff.id} handoff={handoff} />
        ))}
      </ul>
      {loaded.truncated ? (
        <p className="mt-2 text-muted-foreground text-2xs">
          <T>Only the newest are shown.</T>
        </p>
      ) : null}
    </>
  );
}

function HandoffItem({ handoff }: { readonly handoff: CabriCodeHandoff }) {
  const m = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const known = useServerConfigs().has(handoff.environmentId);
  const setStatus = useAtomCommand(setHandoffStatus, { reportFailure: false });
  const remove = useAtomCommand(deleteHandoff, { reportFailure: false });
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: HandoffAction) => {
    setBusy(true);
    setError(null);
    const result =
      action === "delete"
        ? await remove(handoff)
        : await setStatus({ handoff, status: HANDOFF_ACTION_STATUS[action] });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(sharedThreadErrorMessage(squashAtomCommandFailure(result), m));
    }
  };
  return (
    <li className="py-2.5">
      <p dir={textDirection(handoff.title)} className="font-medium text-sm wrap-anywhere">
        {handoff.title}
      </p>
      <p className="mt-0.5 text-2xs text-muted-foreground wrap-anywhere">
        {handoffFacts(handoff, accountId, now, m)}
      </p>
      {handoff.note !== "" ? (
        <p
          dir={textDirection(handoff.note)}
          className="mt-1 whitespace-pre-wrap text-xs wrap-anywhere"
        >
          {handoff.note}
        </p>
      ) : null}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        {known ? (
          <PopoverClose
            render={
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      scopeThreadRef(handoff.environmentId, handoff.threadId),
                    ),
                  });
                }}
              />
            }
          >
            <T>Open thread</T>
          </PopoverClose>
        ) : (
          <span className="me-1 text-2xs text-muted-foreground">
            <T>Connect to its environment to open the thread.</T>
          </span>
        )}
        {handoffActions(handoff, accountId).map((action) => (
          <Button
            key={action}
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => void run(action)}
          >
            {m(HANDOFF_ACTION_LABELS[action])}
          </Button>
        ))}
      </div>
      {error !== null ? (
        <p role="alert" className="mt-1 text-destructive text-xs">
          {error}
        </p>
      ) : null}
    </li>
  );
}
