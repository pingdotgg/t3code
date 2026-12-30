import {
  createSharedThreadProjector,
  sharedThreadAccess,
  sharedThreadActionState,
  sharedThreadOlderCursor,
  sharedThreadOwnerName,
  sharedThreadRequests,
  sharedThreadStatus,
  type SharedThreadAccess,
} from "@t3tools/client-runtime/state/team-relay-shared-threads";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import {
  mergeConversation,
  readCursorAction,
} from "@t3tools/client-runtime/state/team-relay-messaging";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  teamRelayConversationKey,
  type TeamRelayChatChannel,
  type TeamRelayChatHistory,
  type TeamRelayChatOverview,
  type TeamRelayConversation,
} from "@t3tools/contracts/teamRelayChat";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { EllipsisIcon, EyeIcon, LogOutIcon, SquareIcon, UsersIcon } from "lucide-react";
import { useContext, useEffect, useEffectEvent, useState, type ReactNode } from "react";

import { isElectron } from "~/env";
import { useNowMinuteSeconds } from "~/hooks/useNowMinute";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ComposerSurface } from "../chat/ComposerSurface";
import {
  ReadOnlyComposerBar,
  ReadOnlyComposerLead,
  ReadOnlyComposerStatus,
} from "../chat/ReadOnlyComposerBar";
import { ReadOnlyThreadTimeline } from "../chat/ReadOnlyThreadTimeline";
import type { TurnItemSource } from "../chat/timelineRowContext";
import { SHARE_LEVEL_LABELS } from "../settings/teamRelayCommon";
import { WorkspacePaneContext } from "../split/splitViewContext";
import { markMessagingConversationOnScreen } from "../teamRelay/messagingOnScreen";
import { MessagingNotifyMenu } from "../teamRelay/MessagingNotifyMenu";
import {
  TeamRelayComposer,
  type RelayDrafts,
  type TeamRelayComposerSubmit,
} from "../teamRelay/TeamRelayComposer";
import { useTeamRelayChatAction } from "../teamRelay/useTeamRelayChatAction";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

/** Drafts outlive the view, so going to another thread and back keeps what was typed. */
const drafts: RelayDrafts = new Map();

const NO_ATTACHMENT_URLS: ReadonlyMap<string, string> = new Map();
const noAttachmentUrls = () => NO_ATTACHMENT_URLS;
const ignore = () => {};
const renderNothing = () => null;
// The relay carries messages only, so no row has detail to expand.
const NO_DETAIL: TurnItemSource = { detail: () => Atom.make(AsyncResult.initial()) };

/** A thread someone shared through Team Relay, as a normal thread. Key it by its group. */
export function SharedThreadView({
  environmentId,
  groupId,
}: {
  readonly environmentId: EnvironmentId;
  readonly groupId: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const overview = useEnvironmentQuery(
    teamRelayEnvironment.chatOverview({ environmentId, input: {} }),
    messages,
  );
  const channel = overview.data?.channels.find((candidate) => candidate.groupId === groupId);
  if (overview.data !== null && channel?.member === true)
    return (
      <SharedThread
        environmentId={environmentId}
        overview={overview.data}
        channel={channel}
        onChanged={() => overview.refresh()}
      />
    );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <SharedThreadHeader title={channel?.name ?? gt`Shared thread`} />
      {overview.data !== null ? (
        <SharedThreadUnavailable />
      ) : overview.error ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>
              <T>Couldn&apos;t open this thread</T>
            </EmptyTitle>
            <EmptyDescription>
              {teamRelayFailure(overview.failure) ?? overview.error}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="outline" onClick={() => overview.refresh()}>
              <T>Try again</T>
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <SharedThreadLoading />
      )}
    </div>
  );
}

function SharedThreadLoading() {
  return (
    <div className="chat-composer-lane min-h-0 flex-1 py-3" role="status">
      <div className="chat-content-lane flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner size="sm" />
        <T>Opening the shared thread…</T>
      </div>
    </div>
  );
}

function SharedThreadUnavailable() {
  const pane = useContext(WorkspacePaneContext);
  return (
    <Empty>
      <EmptyHeader>
        <EmptyTitle>
          <T>Thread unavailable</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>It&apos;s no longer shared with you. Ask its owner to share it again.</T>
        </EmptyDescription>
      </EmptyHeader>
      {pane?.isSplit ? (
        <EmptyContent>
          <div className="flex items-center gap-2">
            {pane.canGoBackInPane ? (
              <Button size="sm" variant="outline" onClick={pane.onGoBackInPane}>
                <T>Back</T>
              </Button>
            ) : null}
            <Button size="sm" variant="outline" onClick={pane.onClosePane}>
              <T>Close pane</T>
            </Button>
          </div>
        </EmptyContent>
      ) : null}
    </Empty>
  );
}

function SharedThreadHeader({
  title,
  subtitle,
  children,
}: {
  readonly title: string;
  readonly subtitle?: string;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  return (
    <WorkspacePageHeader
      data-chat-header=""
      electron={isElectron}
      className="relative bg-background"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <WorkspaceBreadcrumb ariaLabel={gt`Thread breadcrumb`} className="min-w-0 shrink">
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate" dir={textDirection(title)}>
              {title}
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        {subtitle ? (
          <span className="flex min-w-0 shrink-[2] items-center gap-1.5 text-muted-foreground text-xs">
            <UsersIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{subtitle}</span>
          </span>
        ) : null}
      </div>
      {children}
    </WorkspacePageHeader>
  );
}

function SharedThread({
  environmentId,
  overview,
  channel,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly channel: TeamRelayChatChannel;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const { groupId } = channel;
  const conversation: TeamRelayConversation = { _tag: "group", groupId };
  const conversationKey = teamRelayConversationKey(conversation);
  const newest = useEnvironmentQuery(
    teamRelayEnvironment.chatHistory({ environmentId, input: { conversation } }),
  );
  const live = useEnvironmentQuery(
    teamRelayEnvironment.chatLive({ environmentId, input: { conversation } }),
  );
  const fetchPage = useAtomCommand(teamRelayEnvironment.chatHistoryPage, {
    label: "Shared thread history",
    reportFailure: false,
  });
  const [older, setOlder] = useState<ReadonlyArray<TeamRelayChatHistory>>([]);
  const [olderState, setOlderState] = useState<"idle" | "loading" | "failed">("idle");
  const [project] = useState(() => createSharedThreadProjector());
  const { act, failure, busy } = useTeamRelayChatAction(environmentId);
  const [sentActionId, setSentActionId] = useState<string | null>(null);
  const now = useNowMinuteSeconds();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ping notifications skip the shared thread this view shows while it is mounted.
  useEffect(() => markMessagingConversationOnScreen(conversationKey, true), [conversationKey]);

  const pages = newest.data ? [newest.data, ...older] : older;
  const items = mergeConversation(pages, live.data);
  const access = sharedThreadAccess({ channel, pages, live: live.data, now });
  const projection = project({
    channel,
    people: overview.people,
    items,
    hostOffline: access.hostOffline,
    truncatedNote: gt`_The rest of this message is on the owner's computer._`,
  });
  const working = projection.runs.length > 0;
  const owner = sharedThreadOwnerName(channel, overview) ?? gt`the owner`;

  const readCursor = readCursorAction({ conversation, items, me: overview.me, channel });
  const cursorId = readCursor?._tag === "setReadCursor" ? readCursor.cursor?.eventId : undefined;
  const markRead = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Shared thread read",
    reportFailure: false,
  });
  const markNewestRead = useEffectEvent(() => {
    if (readCursor !== null) void markRead({ environmentId, input: readCursor });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the relay's read cursor in step with the newest comment this view shows.
  useEffect(() => {
    if (cursorId !== undefined) markNewestRead();
  }, [cursorId]);

  const olderCursor = sharedThreadOlderCursor(pages);
  const loadOlder = async () => {
    if (olderCursor === null || olderState === "loading") return;
    setOlderState("loading");
    const nextCursor = pages.at(-1)?.nextCursor;
    const result = await fetchPage({
      environmentId,
      input: { conversation, before: olderCursor, ...(nextCursor ? { cursor: nextCursor } : {}) },
    });
    if (result._tag !== "Success") {
      setOlderState("failed");
      return;
    }
    setOlder((current) => [...current, result.value]);
    setOlderState("idle");
  };

  const threadAction = async (
    input: Omit<Extract<Parameters<typeof act>[0], { _tag: "threadAction" }>, "_tag" | "groupId">,
  ) => {
    setSentActionId(null);
    const result = await act({ _tag: "threadAction", groupId, ...input });
    if (result === null) return false;
    setSentActionId(result.eventId ?? null);
    return true;
  };

  const header = (
    <SharedThreadHeader
      title={channel.name}
      subtitle={channel.owner === true ? gt`Shared by you` : gt`Shared by ${{ name: owner }}`}
    >
      <SharedThreadTools
        environmentId={environmentId}
        channel={channel}
        access={access}
        busy={busy}
        onLeave={async () => {
          if ((await act({ _tag: "leaveThread", groupId })) !== null) onChanged();
        }}
      />
    </SharedThreadHeader>
  );

  const below = (scrollToEnd: () => void) => (
    <SharedThreadComposer
      environmentId={environmentId}
      overview={overview}
      channel={channel}
      access={access}
      owner={owner}
      working={working}
      busy={busy}
      failure={failure}
      action={sharedThreadActionState(items, sentActionId)}
      requests={sharedThreadRequests(items)}
      onPrompt={async (text) => {
        const sent = await threadAction({ action: "send_prompt", text });
        if (sent) scrollToEnd();
        return sent;
      }}
      onComment={async (submit) => {
        const sent =
          (await act({
            _tag: "post",
            groupId,
            content: submit.content,
            clientOperationId: submit.clientOperationId,
          })) !== null;
        if (sent) scrollToEnd();
        return sent;
      }}
      onStop={() => void threadAction({ action: "interrupt" })}
      onAnswer={(requestId, decision) =>
        void threadAction({ action: "answer_approval", requestId, decision })
      }
    />
  );

  return (
    <div
      data-chat-canvas
      className="flex h-full min-h-0 flex-col [--chat-lane-inset-end:0px] [--chat-lane-inset-start:0px] [--chat-timeline-gutter:0px]"
    >
      {header}
      {newest.data === null && projection.visibleTurnItems.length === 0 ? (
        newest.error ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                <T>Couldn&apos;t load this thread&apos;s messages</T>
              </EmptyTitle>
              <EmptyDescription>{newest.error}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" variant="outline" onClick={() => newest.refresh()}>
                <T>Try again</T>
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <SharedThreadLoading />
        )
      ) : projection.visibleTurnItems.length === 0 && olderCursor === null ? (
        <>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <UsersIcon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No messages here yet</T>
              </EmptyTitle>
              <EmptyDescription>
                {channel.owner === true
                  ? gt`Messages show up here as the agent works.`
                  : gt`Messages show up here as the agent works. If this thread already has some, ask ${{ name: owner }} to share it with you again.`}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
          {below(ignore)}
        </>
      ) : (
        <ReadOnlyThreadTimeline
          // No ":" so the timeline finds no environment thread behind the key.
          threadKey={`shared-${encodeURIComponent(groupId)}`}
          projection={projection}
          historyControls={
            olderCursor === null
              ? undefined
              : {
                  hasMoreHistory: true,
                  loading: olderState === "loading",
                  error:
                    olderState === "failed"
                      ? gt`Could not load earlier messages. Try again.`
                      : null,
                  onLoadEarlier: () => void loadOlder(),
                }
          }
          turnItemSource={NO_DETAIL}
          attachmentUrls={noAttachmentUrls}
          onImageExpand={ignore}
          onFileOpen={ignore}
          renderHtmlRender={renderNothing}
        >
          {({ scrollToEnd }) => below(scrollToEnd)}
        </ReadOnlyThreadTimeline>
      )}
    </div>
  );
}

/** The header's right side: the person's level, their notifications and the way out. */
function SharedThreadTools({
  environmentId,
  channel,
  access,
  busy,
  onLeave,
}: {
  readonly environmentId: EnvironmentId;
  readonly channel: TeamRelayChatChannel;
  readonly access: SharedThreadAccess;
  readonly busy: boolean;
  readonly onLeave: () => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const [leaving, setLeaving] = useState(false);
  const { threadId } = channel;
  return (
    <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      {channel.owner === true ? (
        threadId === undefined ? null : (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams({ environmentId, threadId }),
              })
            }
          >
            <T>Open your thread</T>
          </Button>
        )
      ) : (
        <Badge variant="outline">{m(SHARE_LEVEL_LABELS[access.level])}</Badge>
      )}
      <MessagingNotifyMenu
        conversationKey={teamRelayConversationKey({ _tag: "group", groupId: channel.groupId })}
        kind="t3_thread"
      />
      {channel.owner === true || channel.botThread === true ? null : (
        <Menu>
          <MenuTrigger
            render={<Button size="icon-sm" variant="ghost" aria-label={gt`Thread actions`} />}
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem variant="destructive" disabled={busy} onClick={() => setLeaving(true)}>
              <LogOutIcon />
              <T>Leave shared thread</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}
      <AlertDialog open={leaving} onOpenChange={setLeaving}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Leave this shared thread?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>It leaves your Threads list. Its owner can share it with you again.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setLeaving(false);
                void onLeave();
              }}
            >
              <T context="leave a shared thread">Leave</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

/** Where the composer is in any thread, taking what this person's level lets them send. */
function SharedThreadComposer({
  environmentId,
  overview,
  channel,
  access,
  owner,
  working,
  busy,
  failure,
  action,
  requests,
  onPrompt,
  onComment,
  onStop,
  onAnswer,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  readonly channel: TeamRelayChatChannel;
  readonly access: SharedThreadAccess;
  readonly owner: string;
  readonly working: boolean;
  readonly busy: boolean;
  readonly failure: string | null;
  readonly action: ReturnType<typeof sharedThreadActionState>;
  readonly requests: ReturnType<typeof sharedThreadRequests>;
  readonly onPrompt: (text: string) => Promise<boolean>;
  readonly onComment: (submit: TeamRelayComposerSubmit) => Promise<boolean>;
  readonly onStop: () => void;
  readonly onAnswer: (requestId: string, decision: "accept" | "decline") => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [commenting, setCommenting] = useState(false);
  const prompting = access.prompt && !commenting;
  const status = sharedThreadStatus({ access, action, owner }, m);
  return (
    <div className="chat-composer-lane flex shrink-0 flex-col gap-2 pt-1.5 pb-4 sm:pt-2 sm:pb-5">
      <div className="chat-content-lane grid gap-2">
        {access.answer
          ? requests.map((request) => (
              <div
                key={request.requestId}
                className="flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm"
              >
                <span className="min-w-0 flex-1">{gt`The agent is waiting for approval (${{ kind: request.kind }}).`}</span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => onAnswer(request.requestId, "decline")}
                >
                  <T>Decline</T>
                </Button>
                <Button
                  size="xs"
                  disabled={busy}
                  onClick={() => onAnswer(request.requestId, "accept")}
                >
                  <T>Approve</T>
                </Button>
              </div>
            ))
          : null}
        {status ? (
          <p
            role={action?.state === "refused" ? "alert" : "status"}
            className="px-1 text-muted-foreground text-xs"
          >
            {status}
          </p>
        ) : null}
        {access.comment ? (
          <TeamRelayComposer
            drafts={drafts}
            draftKey={JSON.stringify([environmentId, overview.me, channel.groupId])}
            environmentId={environmentId}
            overview={overview}
            groupId={channel.groupId}
            channelName={channel.name}
            members={channel.members}
            label={prompting ? gt`Message the agent` : gt`Comment on this thread`}
            placeholder={
              prompting ? gt`Message the agent…` : gt`Comment for the people in this thread…`
            }
            submitLabel={prompting ? gt`Send to the agent` : gt`Send comment`}
            allowAttachments={false}
            allowMentions={false}
            busy={busy}
            onSubmit={(submit) => (prompting ? onPrompt(submit.content) : onComment(submit))}
            extra={
              access.promptWhenOnline || (working && access.interrupt) ? (
                <div className="flex items-center gap-1.5">
                  {access.promptWhenOnline ? (
                    <ToggleGroup
                      aria-label={gt`Who gets your message`}
                      value={[prompting ? "agent" : "people"]}
                      onValueChange={(next) => {
                        if (next[0] !== undefined) setCommenting(next[0] === "people");
                      }}
                    >
                      <Toggle value="agent" disabled={!access.prompt}>
                        <T context="message the agent, not people">Agent</T>
                      </Toggle>
                      <Toggle value="people">
                        <T context="write a comment, noun">Comment</T>
                      </Toggle>
                    </ToggleGroup>
                  ) : null}
                  {working && access.interrupt ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={onStop}
                    >
                      <SquareIcon aria-hidden />
                      <T context="stop the running agent">Stop</T>
                    </Button>
                  ) : null}
                </div>
              ) : null
            }
          />
        ) : (
          <ComposerSurface.Shell>
            <ComposerSurface.Host>
              <div className="relative z-10">
                <ReadOnlyComposerBar>
                  <ReadOnlyComposerLead>
                    <EyeIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 truncate font-medium text-foreground">
                      <T>Read-only</T>
                    </span>
                  </ReadOnlyComposerLead>
                  <ReadOnlyComposerStatus>
                    {access.deleted
                      ? gt`Deleted by its owner`
                      : gt`Ask ${{ name: owner }} for a higher level to join in`}
                  </ReadOnlyComposerStatus>
                </ReadOnlyComposerBar>
              </div>
            </ComposerSurface.Host>
          </ComposerSurface.Shell>
        )}
        {failure ? (
          <p className="px-1 text-destructive text-xs" role="alert">
            {failure}
          </p>
        ) : null}
      </div>
    </div>
  );
}
