import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { AnychatMessage, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { type ComponentProps, useEffect, useLayoutEffect, useRef, useState } from "react";

import ChatMarkdown from "../../components/ChatMarkdown";
import { AssistantSelectionToolbar } from "../../components/chat/AssistantSelectionToolbar";
import { useChatCanvas } from "../../components/chat/ChatCanvasContext";
import { TimelinePendingApprovalRow } from "../../components/chat/TimelinePendingApprovalRow";
import { ThreadTimeline } from "../../components/chat/ThreadTimeline";
import {
  type TimelineRowSharedState,
  TimelineRowCtx,
} from "../../components/chat/timelineRowContext";
import {
  attachTimelineViewport,
  type TimelineViewport,
} from "../../components/chat/timelineViewport";
import { WorkLogBlock } from "../../components/chat/WorkLog";
import { Spinner } from "../../components/ui/spinner";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useTheme } from "../../hooks/useTheme";
import type { PendingApproval } from "../../session-logic";
import { anychatThreadPath, fetchAnychatPage, onAnychatPageSent } from "./anychatApi";
import {
  type AnychatAccess,
  anychatAccess,
  anychatProject,
  anychatUrl,
  useAnychatStatus,
} from "./anychatConnection";

const RECONNECT_MS = 3_000;
const NO_APPROVALS: ReadonlyArray<PendingApproval> = [];
const NO_REQUEST_IDS: TimelineRowSharedState["respondingRequestIds"] = [];
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;
// Within this distance of the end, new messages keep the view at the end.
const FOLLOW_SLACK_PX = 80;

/** Renders `anychat`'s Chat thread with the timeline's scroll and approval wiring, or T3's standard timeline. */
export function ThreadTimelineOrAnychat({
  anychat,
  ...props
}: ComponentProps<typeof ThreadTimeline> & {
  readonly anychat: Pick<
    ComponentProps<typeof AnychatTimeline>,
    "environmentId" | "threadId" | "bottomInset"
  > | null;
}) {
  if (anychat === null) return <ThreadTimeline {...props} />;
  return (
    <AnychatTimeline
      key={`${anychat.environmentId}:${anychat.threadId}`}
      {...anychat}
      onCite={props.onCiteAssistantText}
      onViewportAttach={props.onViewportAttach}
      pendingApprovals={props.pendingApprovals}
      heldApprovalRequestIds={props.heldApprovalRequestIds}
      respondingRequestIds={props.respondingRequestIds}
      canOperateThread={props.canOperateThread}
      onRespondToApproval={props.onRespondToApproval}
    />
  );
}

interface Files {
  readonly environmentId: EnvironmentId;
  readonly access: AnychatAccess;
  readonly urlFor: (access: AnychatAccess, name: string) => string;
}

function FileImage({ files, name }: { files: Files; name: string }) {
  const [access, setAccess] = useState(files.access);
  const renewed = useRef(false);
  return (
    <img
      src={files.urlFor(access, name)}
      alt={name}
      className="max-h-80 max-w-full rounded-lg"
      onError={() => {
        // An expired media ticket fails the image; one new ticket retries it.
        if (access.credentials || renewed.current) return;
        renewed.current = true;
        void anychatAccess(files.environmentId, true).then((fresh) => {
          if (fresh !== null) setAccess(fresh);
        });
      }}
    />
  );
}

function MessageFiles({ files, names }: { files: Files | null; names: ReadonlyArray<string> }) {
  if (files === null || names.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col items-start gap-2">
      {names.map((name) =>
        IMAGE_FILE.test(name) ? (
          <FileImage key={name} files={files} name={name} />
        ) : (
          <a
            key={name}
            href={files.urlFor(files.access, name)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm underline underline-offset-2"
            onClick={(event) => {
              if (files.access.credentials) return;
              // A ticket in a link can expire before the click; open with a new one.
              event.preventDefault();
              void anychatAccess(files.environmentId, true).then((fresh) => {
                if (fresh === null) return;
                window.open(files.urlFor(fresh, name), "_blank", "noopener,noreferrer");
              });
            }}
          >
            {name}
          </a>
        ),
      )}
    </div>
  );
}

function MessageRow({
  message,
  files,
  environmentId,
  threadId,
}: {
  message: AnychatMessage;
  files: Files | null;
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  if (message.role === "user") {
    return (
      <div className="flex flex-col items-end">
        <div className="max-w-[80%] whitespace-pre-wrap break-words rounded-2xl bg-message px-4 py-2 text-message-foreground">
          {message.text}
        </div>
        <MessageFiles files={files} names={message.files ?? []} />
      </div>
    );
  }
  return (
    <div>
      <div
        data-assistant-citation-source={message.id}
        data-assistant-citation-environment={environmentId}
        data-assistant-citation-thread={threadId}
      >
        <ChatMarkdown
          text={message.text}
          cwd={undefined}
          environmentId={environmentId}
          threadRef={scopeThreadRef(environmentId, threadId)}
        />
      </div>
      <MessageFiles files={files} names={message.files ?? []} />
    </div>
  );
}

const busyOf = (data: string): boolean | null => {
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === "object" &&
      value !== null &&
      "busy" in value &&
      typeof value.busy === "boolean"
      ? value.busy
      : null;
  } catch {
    return null;
  }
};

/** Shows the T3 run's pending approvals; the Chat thread's agent runs as a T3 turn and can ask for them. */
function PendingApprovals({
  approvals,
  respondingRequestIds,
  canOperateThread,
  onRespondToApproval,
}: {
  approvals: ReadonlyArray<PendingApproval>;
  respondingRequestIds: TimelineRowSharedState["respondingRequestIds"];
  canOperateThread: boolean;
  onRespondToApproval: TimelineRowSharedState["onRespondToApproval"];
}) {
  const { resolvedTheme } = useTheme();
  if (approvals.length === 0) return null;
  // The approval row reads only these fields of the timeline row state.
  const rowState = {
    respondingRequestIds,
    canOperateThread,
    onRespondToApproval,
    resolvedTheme,
  } satisfies Partial<TimelineRowSharedState> as TimelineRowSharedState;
  return (
    <TimelineRowCtx value={rowState}>
      <WorkLogBlock>
        {approvals.map((approval) => (
          <TimelinePendingApprovalRow key={approval.requestId} approval={approval} />
        ))}
      </WorkLogBlock>
    </TimelineRowCtx>
  );
}

/**
 * Renders a Chat thread's conversation from `anychat-web` and updates it from the thread event
 * stream. This component replaces T3's timeline while keeping T3's composer below. Key it by
 * thread.
 */
export function AnychatTimeline({
  environmentId,
  threadId,
  onCite,
  bottomInset,
  onViewportAttach,
  pendingApprovals = NO_APPROVALS,
  heldApprovalRequestIds,
  respondingRequestIds = NO_REQUEST_IDS,
  canOperateThread = false,
  onRespondToApproval,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  onCite?: ComponentProps<typeof AssistantSelectionToolbar>["onCite"] | undefined;
  bottomInset: number;
  /** Hears the scroll container, so the composer's page keys scroll this view. */
  onViewportAttach?: ((viewport: TimelineViewport) => () => void) | undefined;
  pendingApprovals?: ReadonlyArray<PendingApproval> | undefined;
  heldApprovalRequestIds?: ReadonlySet<string> | undefined;
  respondingRequestIds?: TimelineRowSharedState["respondingRequestIds"] | undefined;
  canOperateThread?: boolean | undefined;
  onRespondToApproval?: TimelineRowSharedState["onRespondToApproval"];
}) {
  const project = anychatProject(useAnychatStatus(environmentId));
  const registerTimeline = useChatCanvas()?.registerTimeline;
  const [messages, setMessages] = useState<ReadonlyArray<AnychatMessage>>([]);
  const [busy, setBusy] = useState(false);
  const [access, setAccess] = useState<AnychatAccess | null>(null);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the thread's anychat event stream and loads its messages
  useEffect(() => {
    if (project === null) return;
    let disposed = false;
    // Every load and event takes the next number; an answer older than what is shown is dropped.
    let latest = 0;
    const nextTick = () => {
      latest = latest + 1;
      return latest;
    };
    let messagesAt = 0;
    let busyAt = 0;
    let loading: AbortController | null = null;
    let source: EventSource | null = null;
    let reconnect: ReturnType<typeof setTimeout> | undefined;

    const showBusy = (at: number, value: boolean) => {
      if (disposed || at <= busyAt) return;
      busyAt = at;
      setBusy(value);
    };
    const show = (at: number, page: { messages: ReadonlyArray<AnychatMessage>; busy: boolean }) => {
      if (disposed) return;
      if (at > messagesAt) {
        messagesAt = at;
        setMessages(page.messages);
      }
      showBusy(at, page.busy);
    };
    const load = () => {
      const at = nextTick();
      loading?.abort();
      const controller = new AbortController();
      loading = controller;
      fetchAnychatPage(environmentId, project, threadId, controller.signal).then(
        (page) => show(at, { messages: page.messages, busy: page.thread.busy }),
        () => undefined,
      );
    };
    const connect = async (refresh: boolean) => {
      const next = await anychatAccess(environmentId, refresh);
      if (disposed) return;
      if (next === null) {
        // A failed ticket or status read is often brief; try again rather than stay offline.
        reconnect = setTimeout(() => void connect(true), RECONNECT_MS);
        return;
      }
      setAccess(next);
      const events = new EventSource(
        anychatUrl(next, anychatThreadPath(project, threadId, "/events")),
        { withCredentials: next.credentials },
      );
      source = events;
      const onBusy = (event: MessageEvent<string>) => {
        const value = busyOf(event.data);
        if (value !== null) showBusy(nextTick(), value);
      };
      events.addEventListener("ready", (event) => {
        onBusy(event);
        load();
      });
      events.addEventListener("busy", onBusy);
      events.addEventListener("sync", load);
      events.addEventListener("error", () => {
        // The browser retries a dropped stream itself; a refused one (an expired ticket) it gives up on.
        if (events.readyState !== EventSource.CLOSED || disposed) return;
        reconnect = setTimeout(() => void connect(true), RECONNECT_MS);
      });
    };

    load();
    void connect(false);
    const stopSent = onAnychatPageSent(environmentId, threadId, (page) =>
      show(nextTick(), { messages: page.messages, busy: page.thread.busy }),
    );
    return () => {
      disposed = true;
      loading?.abort();
      source?.close();
      clearTimeout(reconnect);
      stopSent();
    };
  }, [environmentId, threadId, project]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the view at the end as messages arrive, unless the user scrolled up
  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (element !== null && following.current) element.scrollTop = element.scrollHeight;
  });

  // Stable, so the container attaches once per mount rather than on every render.
  const attachViewport = useStableCallback((element: HTMLDivElement | null) => {
    viewportRef.current = element;
    setViewport(element);
    if (element === null) return;
    registerTimeline?.(element);
    const timelineViewport = attachTimelineViewport(element);
    const detach = onViewportAttach?.(timelineViewport);
    return () => {
      detach?.();
      timelineViewport.dispose();
      registerTimeline?.(null);
      viewportRef.current = null;
      setViewport(null);
    };
  });
  const approvals = pendingApprovals.filter(
    (approval) => !heldApprovalRequestIds?.has(approval.requestId),
  );

  const files: Files | null =
    access === null || project === null
      ? null
      : {
          environmentId,
          access,
          urlFor: (current, name) =>
            anychatUrl(
              current,
              anychatThreadPath(project, threadId, `/files/${encodeURIComponent(name)}`),
            ),
        };

  return (
    <>
      <div
        ref={attachViewport}
        className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto"
        style={{ paddingBottom: bottomInset }}
        onScroll={(event) => {
          const element = event.currentTarget;
          following.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < FOLLOW_SLACK_PX;
        }}
      >
        <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-4 px-4 py-4">
          {(project === null ? [] : messages).map((message) => (
            <MessageRow
              key={message.id}
              message={message}
              files={files}
              environmentId={environmentId}
              threadId={threadId}
            />
          ))}
          {busy && project !== null ? <Spinner size="md" tone="muted" /> : null}
          <PendingApprovals
            approvals={approvals}
            respondingRequestIds={respondingRequestIds}
            canOperateThread={canOperateThread}
            onRespondToApproval={onRespondToApproval}
          />
        </div>
      </div>
      {onCite ? (
        <AssistantSelectionToolbar
          key={`${environmentId}:${threadId}`}
          viewport={viewport}
          threadRef={scopeThreadRef(environmentId, threadId)}
          onCite={onCite}
        />
      ) : null}
    </>
  );
}
