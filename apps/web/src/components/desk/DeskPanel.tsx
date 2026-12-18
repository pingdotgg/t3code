// oxlint-disable t3code/no-untranslated-copy -- the desk is Evan's personal fork surface and reads in English only
import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useNavigate } from "@tanstack/react-router";
import {
  EyeIcon,
  FlameIcon,
  HashIcon,
  LayoutGridIcon,
  MessageSquarePlusIcon,
  SendIcon,
} from "lucide-react";
import * as Option from "effect/Option";

import { newMessageId, newThreadId } from "../../lib/utils";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import { useProjects } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";
import {
  DESK_BOARD_COLUMNS,
  DESK_UPDATES_PEOPLE,
  DESK_VIEWS,
  type DeskBoardColumn,
  type DeskUpdatesPerson,
  type DeskView,
  useRightPanelStore,
} from "../../rightPanelStore";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { Button } from "../ui/button";
import type { SlackDraft } from "./SlackComposer";
import { SlackActions, askKey, useSlackFeedback } from "./SlackActions";
import { isArchived } from "./slackFeedback";
import { SlackThread } from "./SlackThread";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { paintColumn, type DeskCard, type DeskResult } from "./paint.logic";

type SlackColumnBody =
  | { readonly state: "night" }
  | { readonly state: "ready"; readonly result: DeskResult }
  | { readonly state: "error"; readonly message: string };

const liveProject = (projects: ReadonlyArray<EnvironmentProject>) =>
  projects.find((item) => item.archivedAt == null) ?? null;

const modelForProject = (project: EnvironmentProject): ModelSelection | null => {
  const settings = readEnvironment(project.environmentId)?.serverConfig?.settings;
  const configured = settings
    ? (resolveProjectSettings(settings, project.id, project).settings.defaultModelSelection ?? null)
    : (project.defaultModelSelection ?? null);
  if (configured) return configured;
  if (!settings) return project.defaultModelSelection;
  return resolveProjectDefaultProviderModelSelection(
    readEnvironmentProviders(project.environmentId) ?? [],
    settings,
    project.id,
  );
};

const promptFor = (kind: "slack" | "l3" | "github" | "telegram", result: DeskResult) => {
  const lines = result.items
    .filter((item) => !item.watch)
    .map((item, index) => `${index + 1}. ${item.title}`)
    .join("\n");
  const task =
    kind === "slack"
      ? "Write one Slack reply Evan can paste himself."
      : kind === "l3"
        ? "Write one sentence on which L3 issue Evan should take first."
        : kind === "github"
          ? "Write one sentence on which review Evan should do first."
          : "Write one sentence on the stuck swap Evan should answer first.";
  return [
    task,
    "Do not post, email, merge, edit files, or run commands.",
    "Reply with only that text.",
    "",
    lines,
  ].join("\n");
};

export const SlackColumn = ({
  result,
  isSlack,
  onOpen,
}: {
  result: DeskResult;
  isSlack: boolean;
  onOpen: (environmentId: string, threadId: string) => void;
}) => {
  const feedback = useSlackFeedback();
  const column = paintColumn(
    isSlack && result.archived?.length
      ? { ...result, show: true, items: [...result.items, ...result.archived] }
      : result,
  );
  const drafts = useRef(new Map<string, SlackDraft>());
  const [selection, setSelection] = useState<{ id: string; draft: SlackDraft | undefined } | null>(
    null,
  );
  const environmentId = result.environmentId;
  const openable = (threadId: string) =>
    Boolean(environmentId) && !/^(slack|l3|github|telegram)-/.test(threadId);
  if (column.state === "empty") {
    const ready = openable(column.threadId);
    return (
      <div className="rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">
        <p>Nothing needs you</p>
        <button
          type="button"
          className="mt-2 underline disabled:no-underline disabled:opacity-60"
          disabled={!ready}
          onClick={() => {
            if (environmentId && ready) onOpen(environmentId, column.threadId);
          }}
        >
          {ready ? "Open the hour" : "Writing the hour…"}
        </button>
      </div>
    );
  }
  const all = isSlack ? column.cards.map(feedback.project) : column.cards;
  const priority = (card: DeskCard) =>
    card.watch === "support" ? 0 : card.watch === "context" ? 2 : 1;
  const active = all
    .filter((card) => !isArchived(card.feedback))
    .sort((a, b) => priority(a) - priority(b));
  const archived = all.filter((card) => isArchived(card.feedback));
  const selected = active.find((card) => askKey(card) === selection?.id);
  const undo = archived.find(
    (card) =>
      askKey(card) === feedback.undo?.key && card.feedback?.version === feedback.undo?.version,
  );
  const error = feedback.error && (
    <p role="alert" className="p-2 text-xs text-destructive">
      {feedback.error}
    </p>
  );
  const actions = (card: DeskCard, expanded = false) => (
    <SlackActions
      key={askKey(card) + card.feedback?.rating}
      card={card}
      expanded={expanded}
      pending={feedback.pending}
      change={async (action, note) => {
        const saved = await feedback.change(card, action, note);
        if (saved && isArchived(saved))
          setSelection((current) => (current?.id === askKey(card) ? null : current));
        return saved;
      }}
    />
  );
  const cards = active.map((card) => {
    if (isSlack) {
      const sender = card.sender;
      return (
        <div key={askKey(card)} className="min-w-0 rounded-xl border border-border/80 bg-card">
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() =>
              setSelection({ id: askKey(card), draft: drafts.current.get(askKey(card)) })
            }
            className="flex w-full min-w-0 cursor-pointer flex-col gap-2.5 rounded-t-xl p-3 text-left transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span className="flex w-full min-w-0 items-center gap-2.5">
              <span
                aria-hidden
                className="relative flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-primary/10 text-xs font-semibold text-primary"
              >
                {sender?.name.slice(0, 1).toUpperCase() ?? <HashIcon className="size-4" />}
                {sender?.avatar && (
                  <img
                    alt=""
                    className="absolute inset-0 size-full object-cover"
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    src={sender.avatar}
                    onError={(event) => {
                      event.currentTarget.hidden = true;
                    }}
                  />
                )}
              </span>
              <span className="min-w-0 flex-1">
                {sender && (
                  <span className="block truncate text-compact font-semibold">{sender.name}</span>
                )}
                <span className="block truncate text-xs text-muted-foreground">
                  {card.channelName
                    ? "#" + card.channelName
                    : card.channel
                      ? "#" + card.channel
                      : "Slack"}
                </span>
              </span>
            </span>
            {card.watch && (
              <span
                className={
                  card.watch === "support"
                    ? "text-xs font-medium text-warning-foreground"
                    : "text-xs font-medium text-primary"
                }
              >
                {card.reason}
              </span>
            )}
            <span className="line-clamp-3 text-compact leading-5 text-foreground/85 wrap-anywhere">
              {card.title}
            </span>
          </button>
          {card.messageTs && (
            <div className="mx-2 border-t border-border/60 py-1.5">{actions(card)}</div>
          )}
        </div>
      );
    }
    const ready = openable(card.threadId);
    return (
      <button
        key={card.id}
        type="button"
        disabled={!ready}
        onClick={() => {
          if (environmentId && ready) onOpen(environmentId, card.threadId);
        }}
        className="block w-full rounded-lg border bg-card p-3 text-left text-sm hover:border-foreground/15 disabled:opacity-70"
      >
        <div className="mb-1 truncate font-mono text-xs text-muted-foreground">{card.id}</div>
        <p className="leading-snug">{card.title}</p>
        {card.suggested ? (
          <p className="mt-2 rounded-md bg-muted/30 px-2.5 py-1.5 text-xs leading-snug text-foreground/80">
            {card.suggested}
          </p>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">Writing a reply…</p>
        )}
        <p className="mt-2 text-2xs text-muted-foreground">{card.reason}</p>
      </button>
    );
  });
  return (
    <>
      {!selected && error}
      {undo && (
        <div
          role="status"
          className="flex items-center justify-between gap-1 rounded-lg bg-muted px-2 py-1 text-xs"
        >
          {undo.feedback?.status === "done" ? "Marked done" : "Marked not relevant"}
          <Button
            size="xs"
            variant="ghost"
            disabled={feedback.pending}
            onClick={() => void feedback.change(undo, "undo")}
          >
            Undo
          </Button>
        </div>
      )}
      {cards}
      {active.length === 0 && (
        <p className="rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">
          Nothing needs you
        </p>
      )}
      {archived.length > 0 && (
        <details className="min-w-0 text-xs">
          <summary className="cursor-pointer px-1 py-2 text-muted-foreground">
            Cleared ({archived.length})
          </summary>
          <div className="grid gap-2">
            {archived.map((card) => (
              <div key={askKey(card)} className="grid min-w-0 gap-1.5 rounded-lg border p-2">
                <span className="truncate text-muted-foreground">
                  {card.feedback?.status === "done" ? "Done" : "Rejected"}
                  {card.channelName && " · #" + card.channelName}
                </span>
                <p className="line-clamp-2 wrap-anywhere">{card.title}</p>
                {actions(card)}
              </div>
            ))}
          </div>
        </details>
      )}
      {selected && (
        <SlackThread
          actions={
            <div className="shrink-0 border-b px-3 py-1.5">
              {actions(selected, true)}
              {error}
            </div>
          }
          draft={selection?.draft}
          save={(value) => drafts.current.set(askKey(selected), value)}
          card={selected}
          onClose={() => setSelection(null)}
        />
      )}
    </>
  );
};

const ColumnThread = ({
  result,
  kind,
  api,
  title,
  onOpen,
  onBound,
}: {
  result: DeskResult;
  kind: "slack" | "l3" | "github" | "telegram";
  api: string;
  title: string;
  onOpen?: (environmentId: string, threadId: string) => void;
  onBound: (next: DeskResult) => void;
}) => {
  const projects = useProjects();
  const project = liveProject(projects);
  const environmentId =
    (result.environmentId as EnvironmentId | undefined) ?? project?.environmentId ?? null;
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn);
  const launched = useRef<string | null>(null);
  const savedReply = useRef<string | null>(result.items[0]?.suggested ?? null);
  const realThreadId =
    result.environmentId && !result.threadId.startsWith(`${kind}-`)
      ? (result.threadId as ThreadId)
      : null;
  const thread = useEnvironmentThread(environmentId, realThreadId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- launches the hour's thread on the server once a busy column has no thread yet, then records the id with the desk middleware
  useEffect(() => {
    if (!result.show || result.items.every((item) => item.watch)) return;
    if (result.environmentId || !result.threadId.startsWith(`${kind}-`)) return;
    if (environmentId === null || launched.current === result.threadId || !project) return;
    const model = modelForProject(project);
    if (!model) return;
    launched.current = result.threadId;
    const threadId = newThreadId();
    const projectId: ProjectId = project.id;
    void startTurn({
      environmentId,
      input: {
        threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: promptFor(kind, result),
          attachments: [],
        },
        modelSelection: model,
        titleSeed: title,
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_INTERACTION_MODE,
        bootstrap: {
          createThread: {
            projectId,
            title,
            modelSelection: model,
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            createdAt: new Date().toISOString(),
          },
        },
      },
    }).then(async (outcome) => {
      if (outcome._tag === "Failure") {
        launched.current = null;
        return;
      }
      await fetch(api, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId, environmentId }),
      });
      onBound({
        ...result,
        threadId,
        environmentId,
      });
      onOpen?.(environmentId, threadId);
    });
  }, [api, environmentId, kind, onBound, onOpen, project, result, startTurn, title]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- copies the thread's latest assistant reply into the stored desk result so the card shows it
  useEffect(() => {
    if (!realThreadId || environmentId === null || !Option.isSome(thread.data)) return;
    const [first, ...rest] = result.items.filter((item) => !item.watch);
    if (!first) return;
    const messages = thread.data.value.messages;
    // A Slack hour can contain unrelated follow-ups. Only a single-card opening turn owns a draft.
    if (
      kind === "slack" &&
      (rest.length ||
        !first.messageTs ||
        messages[0]?.role !== "user" ||
        messages[0].text !== promptFor(kind, result) ||
        messages.slice(1).some((m) => m.role === "user"))
    )
      return;
    const reply = messages.findLast(
      (message) => message.role === "assistant" && message.text.trim() && !message.streaming,
    );
    const text = reply?.text.trim();
    if (!text || text === savedReply.current) return;
    savedReply.current = text;
    void fetch(api, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        threadId: realThreadId,
        environmentId,
        suggested: text,
        ...(kind === "slack" ? { suggestionFor: first.id + "/" + first.messageTs } : {}),
      }),
    });
    onBound({
      ...result,
      environmentId,
      threadId: realThreadId,
      items: result.items.map((item) => (item === first ? { ...first, suggested: text } : item)),
    });
  }, [api, environmentId, kind, onBound, realThreadId, result, thread.data]);

  return null;
};

const BoardColumn = ({
  api,
  kind,
  title,
  icon,
  reading,
  onOpen,
}: {
  api: string;
  kind: "slack" | "l3" | "github" | "telegram";
  title: string;
  icon: ReactNode;
  reading: string;
  onOpen: (environmentId: string, threadId: string) => void;
}) => {
  const [body, setBody] = useState<SlackColumnBody | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the desk middleware for this column's typed result once a minute
  useEffect(() => {
    let stop = false;
    const load = () => {
      void fetch(api)
        .then((response) => response.json() as Promise<SlackColumnBody>)
        .then((next) => {
          if (!stop) setBody(next);
        })
        .catch(() => {
          if (!stop) setBody({ state: "error", message: `${title} could not be read.` });
        });
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [api, title]);

  return (
    <section className="flex min-h-0 flex-col gap-2">
      <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
        {icon}
        <span>{title}</span>
      </div>
      {body === null ? (
        <p className="px-1 text-xs text-muted-foreground">{reading}</p>
      ) : body.state === "error" ? (
        <p className="px-1 text-xs text-muted-foreground">{body.message}</p>
      ) : body.state === "night" ? (
        <p className="rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">
          Nothing until 06:00
        </p>
      ) : (
        <>
          <ColumnThread
            result={body.result}
            kind={kind}
            api={api}
            title={title}
            {...(kind === "slack" ? {} : { onOpen })}
            onBound={(result) => setBody({ state: "ready", result })}
          />
          {body.result.watchIncomplete && (
            <p role="status" className="px-1 text-xs text-muted-foreground">
              Some Slack or Help Scout checks failed. Desk will retry next hour.
            </p>
          )}
          <SlackColumn result={body.result} isSlack={kind === "slack"} onOpen={onOpen} />
        </>
      )}
    </section>
  );
};

const VIEW_LABELS: Record<DeskView, string> = {
  board: "Board",
  updates: "Updates",
  daily: "Daily",
  machine: "Machine",
};

type BoardSource = Exclude<DeskBoardColumn, "all" | "watching">;

const BOARD_SOURCES: Record<
  BoardSource,
  { api: string; title: string; reading: string; icon: ComponentType<{ className?: string }> }
> = {
  telegram: {
    api: "/desk-api/telegram",
    title: "Telegram stuck swaps",
    reading: "Reading Telegram…",
    icon: SendIcon,
  },
  l3: { api: "/desk-api/l3", title: "L3 escalations", reading: "Reading Linear…", icon: FlameIcon },
  slack: { api: "/desk-api/slack", title: "Slack asks", reading: "Reading Slack…", icon: HashIcon },
  github: {
    api: "/desk-api/github",
    title: "Reviews requested",
    reading: "Reading GitHub…",
    icon: PullRequestGlyph.pullRequest,
  },
};

const BOARD_COLUMN_LABELS: Record<DeskBoardColumn, string> = {
  all: "All columns",
  telegram: BOARD_SOURCES.telegram.title,
  l3: BOARD_SOURCES.l3.title,
  slack: BOARD_SOURCES.slack.title,
  github: BOARD_SOURCES.github.title,
  watching: "Watching",
};

const UPDATES_PEOPLE: Record<Exclude<DeskUpdatesPerson, "all">, string> = {
  shreyas: "Shreyas",
  vlad: "Vlad",
  evan: "Evan",
  iker: "Iker",
};

const BOARD_COLUMN_ICONS: Record<DeskBoardColumn, ComponentType<{ className?: string }>> = {
  all: LayoutGridIcon,
  telegram: SendIcon,
  l3: FlameIcon,
  slack: HashIcon,
  github: PullRequestGlyph.pullRequest,
  watching: EyeIcon,
};

type DeskExtra = {
  watches: { id: string; title: string }[];
  prompts: string[];
  tasks: { id: string; title: string }[];
  meetings: {
    title: string;
    when: string;
    notes: string | null;
    transcript: string | null;
    notesMissing: string | null;
    transcriptMissing: string | null;
  }[];
  updates: { who: string; issueId: string; title: string; change: string }[];
  l3?: { state: string; message?: string };
  slack?: { state: string; message?: string };
  github?: { state: string; message?: string };
  telegram?: { state: string; message?: string };
};

const postDesk = (api: string, body: Record<string, unknown>) =>
  fetch(api, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const WatchingColumn = ({ watches }: { watches: ReadonlyArray<{ id: string; title: string }> }) => (
  <section className="flex min-w-0 flex-col gap-2">
    <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
      <EyeIcon className="size-3.5" />
      <span>Watching</span>
    </div>
    {watches.length === 0 ? (
      <p className="rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">
        Nothing needs you
      </p>
    ) : (
      watches.map((item) => (
        <div key={item.id} className="rounded-lg border bg-card p-3 text-sm">
          <p>{item.title}</p>
          <button
            type="button"
            className="mt-2 text-xs text-muted-foreground underline"
            onClick={() => void postDesk("/desk-api/watch", { id: item.id })}
          >
            Drop
          </button>
        </div>
      ))
    )}
  </section>
);

/** Tell the desk and Add a watch, folded into a footer until pressed so the report keeps the room. */
const DailyComposer = ({ prompts }: { prompts: ReadonlyArray<string> }) => {
  const [mode, setMode] = useState<"tell" | "watch" | null>(null);
  const [text, setText] = useState("");
  const close = () => {
    setMode(null);
    setText("");
  };
  const submit = () => {
    const value = text.trim();
    if (!value || mode === null) return;
    void postDesk(
      mode === "tell" ? "/desk-api/prompt" : "/desk-api/watch",
      mode === "tell" ? { text: value } : { title: value },
    );
    close();
  };
  return (
    <div className="shrink-0 border-t border-border/60 bg-background">
      {mode === null ? (
        <div className="flex items-center gap-1 px-2 py-1.5">
          <Button variant="ghost-muted" size="compact" onClick={() => setMode("tell")}>
            <MessageSquarePlusIcon />
            Tell the desk
          </Button>
          <Button variant="ghost-muted" size="compact" onClick={() => setMode("watch")}>
            <EyeIcon />
            Add a watch
          </Button>
        </div>
      ) : (
        <form
          className="flex flex-col gap-2 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <span className="text-xs text-muted-foreground">
            {mode === "tell"
              ? "Tell the desk. Starts a meetings thread during the day; waits for 06:00 at night."
              : "Add a watch. It shows in the Watching column until you drop it."}
          </span>
          {mode === "tell" ? (
            <Textarea
              autoFocus
              value={text}
              rows={3}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") close();
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit();
              }}
            />
          ) : (
            <Input
              autoFocus
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") close();
              }}
            />
          )}
          <div className="flex items-center gap-1">
            <Button type="submit" size="compact" disabled={text.trim().length === 0}>
              {mode === "tell" ? "Tell" : "Watch"}
            </Button>
            <Button type="button" variant="ghost-muted" size="compact" onClick={close}>
              Cancel
            </Button>
          </div>
          {mode === "tell" && prompts.length > 0 ? (
            <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
              {prompts.map((prompt) => (
                <p key={prompt}>{prompt}</p>
              ))}
            </div>
          ) : null}
        </form>
      )}
    </div>
  );
};

/**
 * The attention desk as a right-panel surface. The panel owns width, maximize and the sheet on
 * narrow windows; this only lays its pages out for whatever width it gets.
 */
export function DeskPanel({
  threadRef,
  view,
  boardColumn,
  updatesPerson,
}: {
  threadRef: ScopedThreadRef;
  view: DeskView;
  boardColumn: DeskBoardColumn;
  updatesPerson: DeskUpdatesPerson;
}) {
  const navigate = useNavigate();
  // A card's thread opens in the main view with the desk beside it, on the same page, so
  // following a card never loses the board.
  const open = (environmentId: string, threadId: string) => {
    const target = scopeThreadRef(environmentId as EnvironmentId, threadId as ThreadId);
    useRightPanelStore.getState().openDesk(target, { view, boardColumn, updatesPerson });
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) });
  };
  const [extra, setExtra] = useState<DeskExtra | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the desk middleware for watches, prompts, tasks, meetings and updates once a minute
  useEffect(() => {
    let stop = false;
    const load = () => {
      void fetch("/desk-api/board")
        .then((response) => response.json() as Promise<DeskExtra>)
        .then((next) => {
          if (!stop) setExtra(next);
        })
        .catch(() => {
          if (!stop) setExtra(null);
        });
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, []);

  const boardColumns =
    boardColumn === "all"
      ? DESK_BOARD_COLUMNS.filter((name): name is Exclude<DeskBoardColumn, "all"> => name !== "all")
      : [boardColumn];

  return (
    <div className="@container flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/60 px-3 py-1.5">
        <ToggleGroup
          size="segmented"
          variant="segmented"
          value={[view]}
          onValueChange={(next) => {
            const picked = DESK_VIEWS.find((name) => name === next[0]);
            if (picked) useRightPanelStore.getState().setDeskState(threadRef, { view: picked });
          }}
        >
          {DESK_VIEWS.map((name) => (
            <Toggle key={name} value={name}>
              {VIEW_LABELS[name]}
            </Toggle>
          ))}
        </ToggleGroup>
        {view === "board" ? (
          <ToggleGroup
            className="ml-auto"
            size="segmented"
            variant="segmented"
            value={[boardColumn]}
            aria-label="Board columns"
            onValueChange={(next) => {
              const picked = DESK_BOARD_COLUMNS.find((name) => name === next[0]);
              if (picked)
                useRightPanelStore.getState().setDeskState(threadRef, { boardColumn: picked });
            }}
          >
            {DESK_BOARD_COLUMNS.map((name) => {
              const Icon = BOARD_COLUMN_ICONS[name];
              return (
                <SharedTooltipTrigger
                  key={name}
                  render={
                    <Toggle value={name} aria-label={BOARD_COLUMN_LABELS[name]}>
                      <Icon className="size-3.5" />
                    </Toggle>
                  }
                  label={BOARD_COLUMN_LABELS[name]}
                  side="bottom"
                />
              );
            })}
          </ToggleGroup>
        ) : null}
        {view === "updates" ? (
          <ToggleGroup
            className="ml-auto"
            size="segmented"
            variant="segmented"
            value={[updatesPerson]}
            aria-label="People"
            onValueChange={(next) => {
              const picked = DESK_UPDATES_PEOPLE.find((name) => name === next[0]);
              if (picked)
                useRightPanelStore.getState().setDeskState(threadRef, { updatesPerson: picked });
            }}
          >
            {DESK_UPDATES_PEOPLE.map((name) => (
              <Toggle key={name} value={name}>
                {name === "all" ? "All" : UPDATES_PEOPLE[name]}
              </Toggle>
            ))}
          </ToggleGroup>
        ) : null}
      </div>
      {view === "daily" ? (
        <>
          <div className="min-h-0 min-w-0 flex-1 overflow-auto">
            <div className="flex min-w-0 flex-col gap-4 p-4">
              <section>
                <h2 className="mb-2 text-sm font-semibold">Needs you</h2>
                {(extra?.tasks ?? []).map((task) => (
                  <p key={task.id} className="text-sm">
                    <span className="font-mono text-xs text-muted-foreground">{task.id}</span>{" "}
                    {task.title}
                  </p>
                ))}
                {(extra?.tasks ?? []).length === 0 ? (
                  <p className="text-sm text-muted-foreground">No started issues.</p>
                ) : null}
              </section>
              <section>
                <h2 className="mb-2 text-sm font-semibold">Meetings</h2>
                <p className="mb-2 text-xs text-muted-foreground">
                  Finished meetings from the last 18 hours. Notes and transcript are copied from the
                  Docs on the event. Recordings are skipped.
                </p>
                {(extra?.meetings ?? []).map((meeting) => (
                  <article
                    key={meeting.when + meeting.title}
                    className="mb-4 rounded-lg border bg-card p-3 text-sm"
                  >
                    <h3 className="font-medium">{meeting.title}</h3>
                    <p className="mt-2 text-xs text-muted-foreground">Notes</p>
                    <p className="whitespace-pre-wrap">
                      {meeting.notes ?? meeting.notesMissing ?? "No notes doc"}
                    </p>
                    <p className="mt-2 text-xs text-muted-foreground">Transcript</p>
                    <p className="whitespace-pre-wrap">
                      {meeting.transcript ?? meeting.transcriptMissing ?? "No transcript doc"}
                    </p>
                  </article>
                ))}
                {(extra?.meetings ?? []).length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    No finished meetings in the last 18 hours.
                  </p>
                ) : null}
              </section>
            </div>
          </div>
          <DailyComposer prompts={extra?.prompts ?? []} />
        </>
      ) : (
        <div className="scrollbar-gutter-both min-h-0 min-w-0 flex-1 overflow-auto">
          {view === "board" ? (
            <div
              className={
                boardColumn === "all"
                  ? "grid auto-rows-auto grid-cols-[repeat(auto-fill,minmax(min(100%,230px),1fr))] items-start gap-3 p-3"
                  : "mx-auto flex max-w-2xl flex-col p-3"
              }
            >
              {boardColumns.map((name) => {
                if (name === "watching") {
                  return <WatchingColumn key={name} watches={extra?.watches ?? []} />;
                }
                const source = BOARD_SOURCES[name];
                const Icon = source.icon;
                return (
                  <BoardColumn
                    key={name}
                    api={source.api}
                    kind={name}
                    title={source.title}
                    icon={<Icon className="size-3.5" />}
                    reading={source.reading}
                    onOpen={open}
                  />
                );
              })}
            </div>
          ) : null}
          {view === "updates" ? (
            <div
              className={
                updatesPerson === "all"
                  ? "grid auto-rows-auto grid-cols-[repeat(auto-fill,minmax(min(100%,200px),1fr))] items-start gap-3 p-3"
                  : "mx-auto flex max-w-2xl flex-col p-3"
              }
            >
              {(updatesPerson === "all"
                ? (Object.keys(UPDATES_PEOPLE) as Array<Exclude<DeskUpdatesPerson, "all">>)
                : [updatesPerson]
              ).map((name) => {
                const who = UPDATES_PEOPLE[name];
                const rows = (extra?.updates ?? []).filter((row) =>
                  row.who.toLowerCase().includes(who.toLowerCase()),
                );
                return (
                  <section key={name} className="flex min-w-0 flex-col gap-2">
                    <h2 className="px-1 text-xs text-muted-foreground">{who}</h2>
                    {rows.length === 0 ? (
                      <p className="rounded-lg border border-dashed p-3 text-center text-xs text-muted-foreground">
                        Nothing from {who}
                      </p>
                    ) : (
                      rows.map((row) => (
                        <div key={row.issueId} className="rounded-lg border bg-card p-3 text-sm">
                          <p className="font-mono text-xs text-muted-foreground">{row.issueId}</p>
                          <p>{row.title}</p>
                          <p className="mt-2 text-2xs text-muted-foreground">{row.change}</p>
                        </div>
                      ))
                    )}
                  </section>
                );
              })}
            </div>
          ) : null}
          {view === "machine" ? (
            <div className="flex flex-col gap-2 p-4 text-sm">
              {(["telegram", "l3", "slack", "github"] as const).map((source) => (
                <p key={source}>
                  {source}: {extra?.[source]?.state ?? "unread"}
                  {extra?.[source]?.message ? `: ${extra[source]?.message}` : ""}
                </p>
              ))}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
