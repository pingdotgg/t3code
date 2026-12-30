import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { setReminder } from "@t3tools/client-runtime/state/ping-later";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PingLaterItem } from "@t3tools/contracts/pingState";
import type { TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import { Link, Navigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState, type ReactNode } from "react";
import { randomUUID } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useComms } from "../../comms/CommsPage";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Skeleton } from "../../ui/skeleton";
import { ToggleGroup, Toggle } from "../../ui/toggle-group";
import { channelTitle } from "../teamRelayChat.logic";
import { PingSchedule, usePingActions } from "./PingSchedule";

export interface PageProps {
  environmentId: EnvironmentId;
  overview: TeamRelayChatOverview;
}

export function PingPage({
  view,
  children,
}: {
  view: "later" | "drafts";
  children: (props: PageProps) => ReactNode;
}) {
  const gt = useGT();
  const { environmentId } = useComms();
  const config = useServerConfigs().get(environmentId);
  const allowed = useAtomValue(teamRelayEnvironment.updatePingState.permissionAtom(environmentId));
  const overview = useEnvironmentQuery(
    allowed ? teamRelayEnvironment.chatOverview({ environmentId, input: {} }) : null,
  );
  if (!config) return <Skeleton className="h-10 w-full" />;
  if (
    !isPingFeatureOn(config, view) &&
    !(view === "drafts" && isPingFeatureOn(config, "scheduledSend"))
  )
    return <Navigate to="/ping/chat" replace />;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-gutter-both">
      <div className="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-5 sm:px-6" key={environmentId}>
        <header className="flex items-center justify-between gap-2">
          <h1 className="text-xl font-semibold">
            {view === "later" ? gt`Later` : gt`Drafts & sent`}
          </h1>
          <Button
            render={<Link to="/ping/chat" />}
            size="sm"
            variant="ghost"
          >{gt`Back to chat`}</Button>
        </header>
        {!allowed ? (
          <p role="alert">{gt`You don’t have access to this view.`}</p>
        ) : overview.error ? (
          <p role="alert">{overview.error}</p>
        ) : overview.data ? (
          children({ environmentId, overview: overview.data })
        ) : (
          <Skeleton className="h-20 w-full" />
        )}
      </div>
    </div>
  );
}

export function PingDestinationLink({
  overview,
  conversationKey,
  messageId,
  rootId,
}: {
  overview: TeamRelayChatOverview;
  conversationKey: string;
  messageId?: string | undefined;
  rootId?: string | undefined;
}) {
  const gt = useGT();
  const channel = overview.channels.find((c) => c.groupId === conversationKey.slice(2));
  const label = conversationKey.startsWith("c:")
    ? gt`Confidential message`
    : channel
      ? channelTitle(channel, overview)
      : gt`Conversation`;
  return (
    <Link
      className="text-sm font-medium hover:underline"
      to="/ping/chat"
      search={{
        c: conversationKey,
        ...(rootId ? { m: rootId, thread: true } : messageId ? { m: messageId } : {}),
      }}
    >
      <bdi>{label}</bdi>
      {rootId ? gt` · Thread` : ""}
    </Link>
  );
}

export function PingLaterPage() {
  return <PingPage view="later">{(props) => <Later {...props} />}</PingPage>;
}

function Later({ environmentId, overview }: PageProps) {
  const gt = useGT();
  const { save } = usePingActions(environmentId);
  const entries = useAtomValue(teamRelayEnvironment.pingDocument(environmentId, "later"));
  const [tab, setTab] = useState("in_progress");
  const [text, setText] = useState("");
  const [limit, setLimit] = useState(50);
  const items = Object.values(entries ?? {})
    .filter((e) => e.value?.state === tab)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const change = (id: string, value: PingLaterItem | null) =>
    save({
      doc: "later",
      changes: [{ id, value, expectedUpdatedAt: entries?.[id]?.updatedAt ?? null }],
    });
  return (
    <>
      <ToggleGroup
        aria-label={gt`Later status`}
        value={[tab]}
        onValueChange={([next]) => {
          if (next) {
            setLimit(50);
            setTab(next);
          }
        }}
      >
        <Toggle value="in_progress">{gt`In progress`}</Toggle>
        <Toggle value="done">{gt`Done`}</Toggle>
        <Toggle value="archived">{gt`Archived`}</Toggle>
      </ToggleGroup>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim())
            void change(randomUUID(), {
              text: text.trim(),
              createdAt: Date.now(),
              state: "in_progress",
            }).then((ok) => {
              if (ok) {
                setText((old) => (old === text ? "" : old));
                setTab("in_progress");
              }
            });
        }}
      >
        <Input
          placeholder={gt`Add a personal to-do`}
          aria-label={gt`New to-do`}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <Button disabled={!text.trim()} type="submit">{gt`Add`}</Button>
      </form>
      {!entries ? (
        <Skeleton className="h-16 w-full" />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground">{gt`No items here yet.`}</p>
      ) : null}
      <ul className="divide-y">
        {items.slice(0, limit).map(
          ({ id, value }) =>
            value && (
              <li key={id} className="grid gap-2 py-4">
                {value.conversationKey ? (
                  <PingDestinationLink
                    overview={overview}
                    conversationKey={value.conversationKey}
                    messageId={value.eventId}
                  />
                ) : null}
                {value.text && !value.conversationKey?.startsWith("c:") ? (
                  <p dir="auto" className="text-sm wrap-anywhere">
                    {value.text}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-1">
                  {tab === "in_progress" && !value.conversationKey?.startsWith("c:") ? (
                    <PingSchedule
                      trigger={
                        value.remindAt ? new Date(value.remindAt).toLocaleString() : gt`Remind me`
                      }
                      choose={(at) => void change(id, setReminder(value, at))}
                    />
                  ) : null}
                  {value.remindAt !== undefined ? (
                    <Button
                      variant="ghost-muted"
                      size="sm"
                      onClick={() => void change(id, setReminder(value, null))}
                    >{gt`Remove reminder`}</Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void change(id, {
                        ...value,
                        state: tab === "in_progress" ? "done" : "in_progress",
                      })
                    }
                  >
                    {tab === "in_progress" ? gt`Mark done` : gt`Reopen`}
                  </Button>
                  {tab !== "archived" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void change(id, { ...value, state: "archived" })}
                    >{gt`Archive`}</Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="ghost-muted"
                    onClick={() => void change(id, null)}
                  >{gt`Remove`}</Button>
                </div>
              </li>
            ),
        )}
      </ul>
      {items.length > limit ? (
        <Button variant="outline" onClick={() => setLimit(limit + 50)}>{gt`Show more`}</Button>
      ) : null}
    </>
  );
}
