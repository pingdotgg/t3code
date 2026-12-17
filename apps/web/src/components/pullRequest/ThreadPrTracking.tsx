import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  threadPrTrackingActions,
  type ThreadPrTrackingAction,
} from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { threadPullRequestKeyOf } from "@t3tools/client-runtime/thread-pull-requests";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages, type M } from "gt-react";
import { BellIcon, BellOffIcon, ClockIcon } from "lucide-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell, useQuietThreadShell } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function readPrTracking(
  ref: ScopedThreadRef,
  m: M,
  target?: ThreadPrTrackingAction["target"],
) {
  if (!readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) return [];
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(ref.environmentId);
  return threadPrTrackingActions(readThreadShell(ref), config?.environment.capabilities, m, target);
}

export function useChangePrTracking() {
  const watch = useOrchestrationCommand(threadEnvironment.watchPullRequest, {
    reportFailure: true,
  });
  const m = useMessages();
  return (ref: ScopedThreadRef, action: ThreadPrTrackingAction) => {
    const current = readPrTracking(ref, m, action.target).find((item) => item.id === action.id);
    if (!current || current.link.watch?.startedAt !== action.link.watch?.startedAt) return;
    void watch({ environmentId: ref.environmentId, input: current.input });
  };
}

function useTrackingChoices(
  threadRef: ScopedThreadRef,
  detail?: { url: string; isDraft: boolean },
) {
  const m = useMessages();
  const thread = useQuietThreadShell(threadRef);
  const caps = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(threadRef.environmentId)?.environment.capabilities,
  );
  const permitted = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  if (!permitted) return [];
  if (!detail) return threadPrTrackingActions(thread, caps, m);
  const key = sourceControlClients.parseChangeRequestUrl(detail.url)?.link;
  return key
    ? threadPrTrackingActions(thread, caps, m, {
        key: threadPullRequestKeyOf(key),
        isDraft: detail.isDraft,
      })
    : [];
}

function Choices({
  choices,
  threadRef,
}: {
  choices: readonly ThreadPrTrackingAction[];
  threadRef: ScopedThreadRef;
}) {
  const change = useChangePrTracking();
  return choices.map((choice) => {
    const Icon = choice.link.watch?.inbox?.once
      ? ClockIcon
      : choice.input.watching
        ? BellIcon
        : BellOffIcon;
    return (
      <MenuItem
        key={choice.id}
        onClick={(event) => {
          event.stopPropagation();
          change(threadRef, choice);
        }}
      >
        <Icon className="size-3.5" />
        {choice.label}
        {choices.length > 1 ? <MenuItemDetail>{choice.key}</MenuItemDetail> : null}
      </MenuItem>
    );
  });
}

export function ThreadPrTrackingMenuItems({
  threadRef,
  detail,
}: {
  threadRef: ScopedThreadRef;
  detail?: { url: string; isDraft: boolean };
}) {
  const choices = useTrackingChoices(threadRef, detail);
  if (!choices.length) return null;
  return (
    <>
      <Choices threadRef={threadRef} choices={choices} />
      {!detail ? <MenuSeparator /> : null}
    </>
  );
}

export function ThreadPrTrackingButton({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const choices = useTrackingChoices(threadRef);
  const change = useChangePrTracking();
  const first = choices[0];
  if (!first) return null;
  const single = choices.length === 1;
  const inbox = single ? first.link.watch?.inbox : undefined;
  const label = single
    ? inbox
      ? inbox.once
        ? gt`Until next update`
        : gt`Tracking`
      : first.label
    : gt`PR tracking`;
  const Icon = inbox?.once ? ClockIcon : BellIcon;
  const direct = single && first.input.watching;
  const button = (
    <Button
      size="xs"
      variant={inbox ? "outline" : "ghost-muted"}
      aria-label={label}
      onClick={direct ? () => change(threadRef, first) : undefined}
    >
      <Icon aria-hidden className="size-3.5" />
      <span className="hidden @min-[20rem]/thread-header:inline">{label}</span>
    </Button>
  );
  if (direct)
    return <SharedTooltipTrigger render={button} label={first.label + " · " + first.key} />;
  return (
    <Menu>
      <MenuTrigger render={button} />
      <MenuPopup align="end">
        <Choices threadRef={threadRef} choices={choices} />
      </MenuPopup>
    </Menu>
  );
}
