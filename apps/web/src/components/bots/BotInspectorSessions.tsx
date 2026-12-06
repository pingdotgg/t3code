import type { BotProfile, BotSession, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { botPlatformEnvironment } from "~/state/botPlatform";
import { useEnvironmentQuery } from "~/state/query";
import { formatRelativeTimeLabel } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { useOpenBotConversation } from "./useBotPlatform";

const RECENT_SESSION_LIMIT = 20;

function SessionButton({
  session,
  current,
  nowMs,
  excerpt,
  onOpen,
}: {
  readonly session: BotSession;
  readonly current: boolean;
  readonly nowMs: number;
  readonly excerpt?: string;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        data-current={current}
        className="flex w-full cursor-pointer flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[current=true]:bg-accent"
      >
        <span className="flex w-full items-center gap-2 text-xs text-foreground">
          <span className="min-w-0 flex-1 truncate">
            {session.title ??
              (session.endedAt === null ? gt("Current session") : gt("Earlier session"))}
          </span>
          <span className="shrink-0 text-muted-foreground">
            {formatRelativeTimeLabel(session.startedAt, nowMs)}
          </span>
        </span>
        {excerpt ? (
          <span className="line-clamp-2 text-xs text-muted-foreground">{excerpt}</span>
        ) : null}
      </button>
    </li>
  );
}

export function BotInspectorSessions({
  environmentId,
  bot,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly bot: BotProfile;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  const [starting, setStarting] = useState(false);
  const { openThread, startSession } = useOpenBotConversation();
  const sessions = useEnvironmentQuery(
    botPlatformEnvironment.sessionsList({
      environmentId,
      input: { botId: bot.id, includeEnded: true, limit: RECENT_SESSION_LIMIT },
    }),
  );
  const hits = useEnvironmentQuery(
    query.length === 0
      ? null
      : botPlatformEnvironment.sessionsSearchHistory({
          environmentId,
          input: { botId: bot.id, query, limit: RECENT_SESSION_LIMIT },
        }),
  );

  const startNew = async () => {
    setStarting(true);
    await startSession(environmentId, bot.id, {
      botName: bot.name,
      currentThreadId: threadId,
    });
    setStarting(false);
  };

  return (
    <div className="flex flex-col gap-2">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setQuery(draft.trim());
        }}
      >
        <Input
          size="sm"
          type="search"
          aria-label={gt("Search past sessions")}
          placeholder={gt("Search past sessions")}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            if (event.target.value.trim().length === 0) setQuery("");
          }}
        />
      </form>
      {query.length > 0 ? (
        hits.data === null || hits.data.hits.length === 0 ? (
          <p className="px-2 text-xs text-muted-foreground">
            {hits.isPending ? gt("Searching…") : gt("Nothing found in past sessions.")}
          </p>
        ) : (
          <ul className="flex flex-col">
            {hits.data.hits.map((hit) => (
              <SessionButton
                key={`${hit.session.id}:${hit.occurredAt ?? ""}:${hit.excerpt}`}
                session={hit.session}
                current={hit.session.threadId === threadId}
                nowMs={nowMs}
                excerpt={hit.excerpt}
                onOpen={() => void openThread(environmentId, hit.session.threadId)}
              />
            ))}
          </ul>
        )
      ) : (
        <ul className="flex flex-col">
          {(sessions.data?.sessions ?? []).map((session) => (
            <SessionButton
              key={session.id}
              session={session}
              current={session.threadId === threadId}
              nowMs={nowMs}
              onOpen={() => void openThread(environmentId, session.threadId)}
            />
          ))}
        </ul>
      )}
      <Button size="xs" variant="outline" disabled={starting} onClick={() => void startNew()}>
        <PlusIcon />
        <T>Start new session</T>
      </Button>
    </div>
  );
}
