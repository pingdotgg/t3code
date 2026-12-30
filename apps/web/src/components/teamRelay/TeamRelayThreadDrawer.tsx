import type { PingGroupTarget } from "@t3tools/client-runtime/state/ping-mentions";
import { pingRepliesOnly } from "@t3tools/client-runtime/state/ping-emoji";
import { draftId } from "@t3tools/client-runtime/state/ping-sidebar";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  TeamRelayComposer,
  type RelayDrafts,
  type TeamRelayComposerCommands,
  type TeamRelayComposerSubmit,
} from "./TeamRelayComposer";
import {
  TeamRelayMessageRow,
  type TeamRelayMessageCapabilities,
  type TeamRelayMessageHandlers,
} from "./TeamRelayMessageRow";
import { PingThreadsFollow, usePingThreadItems } from "./ping/PingThreadsFollow";
import { threadOf, type TeamRelayMessageItem } from "./teamRelayChat.logic";

export function TeamRelayThreadDrawer({
  drafts,
  environmentId,
  overview,
  groupId,
  channelName,
  members,
  rootId,
  highlightedId,
  items: channelItems,
  can,
  handlers,
  canWrite,
  busy,
  onPost,
  onShowSource,
  onClose,
  onInvite,
  commands,
  groups,
  localReplies,
}: {
  readonly drafts: RelayDrafts;
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly groupId: string;
  readonly channelName: string;
  readonly members: ReadonlyArray<string>;
  readonly highlightedId: string | undefined;
  readonly rootId: string;
  readonly items: ReadonlyArray<TeamRelayMessageItem>;
  readonly can: TeamRelayMessageCapabilities;
  readonly handlers: TeamRelayMessageHandlers;
  readonly canWrite: boolean;
  readonly busy: boolean;
  readonly onPost: (submit: TeamRelayComposerSubmit, alsoToChannel: boolean) => Promise<boolean>;
  /** Scrolls the channel to the thread's first message; undefined when it isn't loaded there. */
  readonly onShowSource: (() => void) | undefined;
  readonly onClose: () => void;
  /** Opens the thread invite form for a reply here. */
  readonly onInvite?: (() => void) | undefined;
  readonly commands?: TeamRelayComposerCommands | undefined;
  readonly groups?: ReadonlyArray<PingGroupTarget> | undefined;
  /** Command answers only this person sees, after the newest reply. */
  readonly localReplies?: ReactNode;
}) {
  const gt = useGT();
  const repliesOnly = pingRepliesOnly(overview.channels.find((c) => c.groupId === groupId));
  const [alsoToChannel, setAlsoToChannel] = useState(false);
  const items = usePingThreadItems(environmentId, groupId, rootId, channelItems);
  const { root, replies } = threadOf(items, rootId);
  const threadCan = { ...can, reply: false };

  return (
    <aside
      aria-label={gt`Thread`}
      className="@container/pane flex min-h-0 min-w-0 flex-1 flex-col @3xl/messaging:w-[26rem] @3xl/messaging:flex-none @3xl/messaging:border-border @3xl/messaging:border-s @3xl/messaging:bg-messaging-elevated/60"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <header
        data-chat-header
        className={cn(
          "flex h-(--workspace-topbar-height) shrink-0 items-center gap-1 border-border border-b bg-background ps-2 pe-(--workspace-gutter-end) @3xl/messaging:bg-transparent @3xl/messaging:ps-5",
          isElectron && "drag-region wco:pe-(--workspace-native-controls-inset)",
        )}
      >
        <Button
          size="icon-sm"
          variant="ghost"
          className="@3xl/messaging:hidden"
          onClick={onClose}
          aria-label={gt`Back to ${{ channel: channelName }}`}
        >
          <ArrowLeftIcon />
        </Button>
        <h2 className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="font-bold text-lg">
            <T>Thread</T>
          </span>
          <span className="truncate text-messaging-muted text-sm">{channelName}</span>
        </h2>
        {handlers.pingThread ? (
          <PingThreadsFollow drawer {...{ environmentId, groupId, overview, rootId, items }} />
        ) : null}
        <Button
          size="icon-sm"
          variant="ghost"
          className="hidden @3xl/messaging:inline-flex"
          aria-label={gt`Close thread`}
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </header>
      <div className="messages-timeline-scroll min-h-0 flex-1 overflow-y-auto overscroll-y-contain pt-4 pb-2">
        <div className="chat-content-lane">
          {root ? (
            <TeamRelayMessageRow
              item={root}
              overview={overview}
              thread={null}
              can={threadCan}
              handlers={handlers}
              highlighted={false}
              busy={busy}
            />
          ) : (
            <p className="px-3 py-2 text-messaging-muted text-sm @md/pane:px-5">
              {gt`This thread's first message isn't loaded. Scroll the channel back to find it.`}
            </p>
          )}
          <div className="my-1 flex h-7 items-center gap-2 px-3 font-medium text-messaging-muted text-xs @md/pane:px-5">
            <span>
              {replies.length === 1 ? gt`1 reply` : gt`${{ count: replies.length }} replies`}
            </span>
            <span aria-hidden className="h-px flex-1 bg-border" />
            {onShowSource ? (
              <button
                type="button"
                className="rounded-sm font-semibold text-info-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                onClick={onShowSource}
              >
                <T context="jump to the thread's first message in its channel">View in channel</T>
              </button>
            ) : null}
          </div>
          {replies.map((reply) => (
            <TeamRelayMessageRow
              key={reply.id}
              item={reply}
              overview={overview}
              thread={null}
              can={threadCan}
              handlers={handlers}
              highlighted={reply.id === highlightedId}
              busy={busy}
            />
          ))}
          {localReplies}
        </div>
      </div>
      {canWrite ? (
        <div className="px-3 pt-2 pb-3 @md/pane:px-5">
          <div className="chat-content-lane">
            <TeamRelayComposer
              drafts={drafts}
              draftKey={draftId("g:" + groupId, rootId)}
              environmentId={environmentId}
              overview={overview}
              groupId={groupId}
              channelName={channelName}
              members={members}
              label={gt`Reply in thread`}
              placeholder={gt`Reply…`}
              submitLabel={gt`Reply`}
              allowAttachments
              allowMentions
              busy={busy}
              autoFocus
              commands={commands}
              groups={groups}
              onSubmit={async (submit) => {
                const ok = await onPost(submit, !repliesOnly && alsoToChannel);
                if (ok) setAlsoToChannel(false);
                return ok;
              }}
              onEscape={onClose}
              invite={onInvite ? { onInvite } : undefined}
              footer={
                repliesOnly ? null : (
                  <label className="flex min-w-0 cursor-pointer items-center gap-1.5 hover:text-foreground">
                    <Checkbox
                      checked={alsoToChannel}
                      onCheckedChange={(checked) => setAlsoToChannel(checked === true)}
                    />
                    <span className="truncate">{gt`Also send to ${{ channel: channelName }}`}</span>
                  </label>
                )
              }
            />
          </div>
        </div>
      ) : null}
    </aside>
  );
}
