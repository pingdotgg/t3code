import { scheduledTaskDestinationRows } from "@t3tools/client-runtime/scheduled-task-destination";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpIcon,
  ArrowUpRightIcon,
  ChevronDownIcon,
  MessageSquareIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type FormEvent, type RefObject } from "react";

import { Button } from "../components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSearchInput,
  MenuSeparator,
  MenuTrigger,
} from "../components/ui/menu";
import { markdownPlainText } from "../components/chat/timelineMinimapItems";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Spinner } from "../components/ui/spinner";
import { toastManager } from "../components/ui/toast";
import {
  useDestinationThreadShells,
  useQuietThreadShell,
  useThreadVisibleTurnItems,
} from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import { WIDGET_COPY } from "./widgetCopy";
import { setWidgetLive, useWidgetLiveStore, widgetKey } from "./widgetLiveStore";
import { changeWidget, type WidgetPin } from "./widgetPinsStore";
import { textDirection } from "../textDirection";
import { useWidgetThread, widgetThreadRef } from "./widgetThread";

const SEARCH_THRESHOLD = 8;
const MAX_ROWS = 40;

const showError = (error: unknown, title: string) =>
  toastManager.add({
    type: "error",
    title,
    description: error instanceof Error ? error.message : undefined,
  });

/** T3's own message box under every widget. What is typed here goes to the widget's thread. */
export function WidgetChatBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
}) {
  const { threadRef, pin } = props;
  const gt = useGT();
  const m = useMessages();
  const key = widgetKey(threadRef, pin.id);
  const draft = useWidgetLiveStore((state) => state.draft[key]) ?? "";
  const context = useWidgetLiveStore((state) => state.context[key]);
  const { send } = useWidgetThread(threadRef, pin);
  const text = draft.trim();
  const messageRef = useRef<HTMLTextAreaElement>(null);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (text === "") return;
    setWidgetLive("draft", key, undefined);
    try {
      await send(context === undefined ? text : `${text}\n\n${context.text}`);
    } catch (error) {
      const typedMeanwhile = useWidgetLiveStore.getState().draft[key];
      setWidgetLive("draft", key, typedMeanwhile ? `${text}\n\n${typedMeanwhile}` : draft);
      showError(error, gt`Message not sent`);
    }
  };

  return (
    <div className="shrink-0 border-border border-t bg-background p-2.5">
      <div className="mx-auto w-full max-w-3xl">
        <WidgetThreadActivity threadRef={threadRef} pin={pin} />
        <form
          onSubmit={(event) => void submit(event)}
          className="rounded-xl border border-border bg-card transition-colors focus-within:border-ring/60"
        >
          {context === undefined ? null : (
            <div className="flex px-2.5 pt-2.5">
              <span className="flex max-w-full items-center gap-1 rounded-md bg-accent py-0.5 pr-1 pl-2 text-accent-foreground text-xs motion-safe:transition-[opacity,scale] motion-safe:duration-150 motion-safe:starting:scale-95 motion-safe:starting:opacity-0">
                <span dir="auto" className="truncate">
                  {context.label}
                </span>
                <Button
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={gt`Remove ${{ label: context.label }}`}
                  onClick={() => setWidgetLive("context", key, undefined)}
                >
                  <XIcon />
                </Button>
              </span>
            </div>
          )}
          <textarea
            ref={messageRef}
            rows={1}
            value={draft}
            aria-label={gt`Message for ${{ widget: pin.name }}`}
            placeholder={
              context === undefined
                ? gt`Ask about ${{ widget: pin.name }}`
                : gt`Ask about ${{ item: context.label }}`
            }
            onChange={(event) => setWidgetLive("draft", key, event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void submit();
            }}
            className="field-sizing-content block max-h-40 w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-foreground text-sm outline-none placeholder:text-muted-foreground"
          />
          <div className="flex items-center gap-2 p-1.5">
            <WidgetThreadMenu threadRef={threadRef} pin={pin} messageRef={messageRef} />
            <span className="flex-1" />
            <SharedTooltipTrigger
              render={
                <Button
                  type="submit"
                  size="icon-sm-pill"
                  disabled={text === ""}
                  aria-label={m(WIDGET_COPY.send)}
                />
              }
              label={m(WIDGET_COPY.send)}
            >
              <ArrowUpIcon />
            </SharedTooltipTrigger>
          </div>
        </form>
      </div>
    </div>
  );
}

/** What the linked thread is doing or last said. Its own thread already shows that beside it. */
function WidgetThreadActivity(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
}) {
  const { threadRef, pin } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const target = widgetThreadRef(threadRef, pin);
  const shell = useQuietThreadShell(target);
  const last = useThreadVisibleTurnItems(pin.linkedThreadId === undefined ? null : target).findLast(
    ({ item }) => item.type === "assistant_message" || item.type === "user_message",
  )?.item;
  if (pin.linkedThreadId === undefined || shell === null) return null;
  const status = resolveThreadListStatus(shell);
  const working = status === "preparing" || status === "working" || status === "waiting";
  const needsYou =
    status === "approval" || status === "input" || status === "action" || status === "request";
  const reply =
    last?.type === "assistant_message" ? markdownPlainText(last.text.slice(0, 600)) : "";
  if (!working && !needsYou && reply === "") return null;
  return (
    <div className="flex items-start gap-2 px-1.5 pb-2 text-muted-foreground text-xs">
      {working ? <Spinner aria-hidden size="sm" /> : null}
      <p dir="auto" className="line-clamp-2 min-w-0 flex-1" aria-live="polite">
        {working ? (
          <T>
            <Var>{shell.title}</Var> is working
          </T>
        ) : needsYou ? (
          <T>
            <Var>{shell.title}</Var> needs your answer
          </T>
        ) : (
          reply
        )}
      </p>
      <Button
        size="xs"
        variant="ghost-muted"
        aria-label={gt`Open ${{ title: shell.title }}`}
        onClick={() =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(target),
          })
        }
      >
        <T>Open thread</T>
        <ArrowUpRightIcon />
      </Button>
    </div>
  );
}

function WidgetThreadMenu(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  readonly messageRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const { threadRef, pin } = props;
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const { linkNew } = useWidgetThread(threadRef, pin);
  const linked = useQuietThreadShell(widgetThreadRef(threadRef, pin));
  const label = linked?.title ?? gt`Pick a thread`;

  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <Button size="xs" variant="ghost-muted" aria-label={gt`Thread: ${{ title: label }}`} />
        }
      >
        {creating ? <Spinner aria-hidden size="sm" /> : <MessageSquareIcon />}
        <span className="max-w-48 truncate" dir={textDirection(label)}>
          {label}
        </span>
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="start" side="top" className="w-72" finalFocus={props.messageRef}>
        <WidgetThreadChoices
          threadRef={threadRef}
          pin={pin}
          onPick={(threadId) => {
            setOpen(false);
            void changeWidget(threadRef, pin.id, {
              type: "set",
              linkedThreadId: threadId === threadRef.threadId ? null : threadId,
            }).then((result) => {
              if (result._tag === "Failure") showError(null, gt`Could not link the thread.`);
            });
          }}
          onNew={() => {
            setCreating(true);
            void linkNew()
              .catch((error: unknown) => showError(error, gt`No thread created`))
              .finally(() => setCreating(false));
          }}
        />
      </MenuPopup>
    </Menu>
  );
}

function WidgetThreadChoices(props: {
  readonly threadRef: ScopedThreadRef;
  readonly pin: WidgetPin;
  readonly onPick: (threadId: ThreadId) => void;
  readonly onNew: () => void;
}) {
  const { threadRef, pin } = props;
  const gt = useGT();
  const [query, setQuery] = useState("");
  const owner = useQuietThreadShell(threadRef);
  const shells = useDestinationThreadShells(true);
  const currentId = widgetThreadRef(threadRef, pin).threadId;
  const rows = scheduledTaskDestinationRows(shells, {
    environmentId: threadRef.environmentId,
    projectId: owner?.projectId ?? null,
    current: { id: threadRef.threadId, title: owner?.title ?? gt`This thread` },
    query,
    untitledTitle: gt`Untitled thread`,
  });
  const searchable = query !== "" || rows.length > SEARCH_THRESHOLD;
  return (
    <>
      {searchable ? (
        <MenuSearchInput
          autoFocus
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          placeholder={gt`Search threads`}
          aria-label={gt`Search threads`}
        />
      ) : null}
      <MenuItem onClick={props.onNew}>
        <PlusIcon />
        <T>New thread</T>
      </MenuItem>
      <MenuSeparator />
      <MenuGroup>
        <MenuGroupLabel>
          <T>Send messages to</T>
        </MenuGroupLabel>
        <MenuRadioGroup
          value={currentId}
          onValueChange={(threadId) => props.onPick(threadId as ThreadId)}
        >
          {rows.slice(0, MAX_ROWS).map((row) => (
            <MenuRadioItem key={row.id} value={row.id}>
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate" dir={textDirection(row.title)}>
                  {row.title}
                </span>
                {row.id === threadRef.threadId ? (
                  <span className="shrink-0 text-muted-foreground text-xs">
                    <T>This thread</T>
                  </span>
                ) : null}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuGroup>
    </>
  );
}
