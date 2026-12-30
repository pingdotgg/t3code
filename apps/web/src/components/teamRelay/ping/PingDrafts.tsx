import { useLocation } from "@tanstack/react-router";
import { useAtomValue } from "@effect/atom-react";
import { pingGroupMentionsIn } from "@t3tools/client-runtime/state/ping-mentions";
import { mentionedPubkeys } from "../teamRelayChat.logic";
import { draftDestination } from "@t3tools/client-runtime/state/ping-drafts";
import { editableMessage, localTimeInput } from "@t3tools/client-runtime/state/ping-later";
import { pingActivity, pingScope, draftId } from "@t3tools/client-runtime/state/ping-sidebar";
import type { PingScheduledMessage, PingStateEntry } from "@t3tools/contracts/pingState";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Skeleton } from "../../ui/skeleton";
import { Textarea } from "../../ui/textarea";
import { ToggleGroup, Toggle } from "../../ui/toggle-group";
import { PingDestinationLink, PingPage, type PageProps } from "./PingLater";
import { usePingActions } from "./PingSchedule";

const off = Atom.make(null);

export function PingDraftsPage() {
  return <PingPage view="drafts">{(props) => <Drafts {...props} />}</PingPage>;
}

function Drafts({ environmentId, overview }: PageProps) {
  const gt = useGT();
  const { drafts, scheduled, saveDrafts } = usePingActions(environmentId);
  const activity = useAtomValue(pingActivity(pingScope(environmentId, overview.me)));
  const recent = useSyncExternalStore(activity.subscribe, activity.read);
  const entries = useAtomValue(
    drafts ? teamRelayEnvironment.pingDocument(environmentId, "drafts") : off,
  );
  const messages = useAtomValue(
    scheduled ? teamRelayEnvironment.pingDocument(environmentId, "scheduled") : off,
  );
  const hash = useLocation({ select: (location) => location.hash });
  const [tab, setTab] = useState(drafts && hash !== "scheduled" ? "drafts" : "scheduled");
  const [limit, setLimit] = useState(50);
  const selected = tab === "scheduled" && !scheduled ? "drafts" : tab;
  const pending = Object.values(messages ?? {})
    .filter((e) => e.value && e.value.state !== "sent")
    .sort((a, b) => a.value!.sendAt - b.value!.sendAt);
  const sent = Object.values(messages ?? {})
    .filter((e) => e.value?.state === "sent")
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const unsent = [
    ...Object.values(entries ?? {})
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .flatMap(({ id, value }) =>
        value
          ? [
              {
                id,
                ...draftDestination(id),
                text: value.text || value.attachments.map((file) => file.name).join(", "),
                synced: true,
              },
            ]
          : [],
      ),
    ...recent.drafts.flatMap((item) => {
      if (drafts && !item.key.startsWith("c:")) return [];
      const id = draftId(item.key, item.rootId);
      return [
        {
          ...item,
          id,
          text: item.key.startsWith("c:") ? "" : activity.drafts.get(id)?.text,
          synced: false,
        },
      ];
    }),
  ];
  const loading =
    (selected === "drafts" && drafts && !entries) ||
    (selected !== "drafts" && scheduled && !messages);
  const count =
    selected === "drafts"
      ? unsent.length
      : selected === "scheduled"
        ? pending.length
        : sent.length + recent.sent.length;
  return (
    <>
      <ToggleGroup
        aria-label={gt`Messages`}
        value={[selected]}
        onValueChange={([next]) => {
          if (next) {
            setTab(next);
            setLimit(50);
          }
        }}
      >
        <Toggle value="drafts">{gt`Drafts`}</Toggle>
        {scheduled ? <Toggle value="scheduled">{gt`Scheduled`}</Toggle> : null}
        <Toggle value="sent">{gt`Sent`}</Toggle>
      </ToggleGroup>
      {selected === "scheduled" ? (
        <p className="text-muted-foreground text-sm">{gt`Messages send when the computer that scheduled them is on. Connect to that computer to edit or cancel.`}</p>
      ) : null}
      {selected === "sent" ? (
        <p className="text-muted-foreground text-sm">
          {scheduled
            ? gt`Sent this session and delivered scheduled messages.`
            : gt`Sent this session`}
        </p>
      ) : null}
      {loading ? (
        <Skeleton className="h-20 w-full" />
      ) : !count ? (
        <p className="text-muted-foreground text-sm">{gt`No messages here yet.`}</p>
      ) : null}
      <ul className="divide-y">
        {selected === "drafts"
          ? unsent.slice(0, limit).map((item) => (
              <li key={item.id} className="flex items-start justify-between gap-3 py-4">
                <div className="min-w-0">
                  <PingDestinationLink
                    overview={overview}
                    conversationKey={item.key}
                    rootId={item.rootId}
                  />
                  <p dir="auto" className="line-clamp-3 text-sm wrap-anywhere">
                    {item.text}
                  </p>
                </div>
                <Button
                  variant="ghost-muted"
                  size="sm"
                  onClick={() => {
                    if (item.synced)
                      activity.drafts.queue.put(
                        {
                          id: item.id,
                          value: null,
                          expectedUpdatedAt: entries![item.id]!.updatedAt,
                        },
                        saveDrafts,
                      );
                    else activity.drafts.delete(item.id);
                  }}
                >{gt`Discard`}</Button>
              </li>
            ))
          : null}
        {selected === "sent"
          ? recent.sent.map((item) => (
              <li key={item.sentId} className="py-4">
                <PingDestinationLink
                  overview={overview}
                  conversationKey={item.key}
                  messageId={item.messageId}
                  rootId={item.rootId}
                />
                <p dir="auto" className="line-clamp-3 text-sm wrap-anywhere">
                  {item.excerpt}
                </p>
              </li>
            ))
          : null}
        {selected !== "drafts"
          ? (selected === "scheduled" ? pending : sent)
              .slice(0, limit)
              .map((entry) => (
                <ScheduledRow
                  key={entry.id + ":" + entry.value!.state + ":" + (entry.value!.eventId ?? "")}
                  entry={entry}
                  overview={overview}
                  environmentId={environmentId}
                />
              ))
          : null}
      </ul>
      {count > limit + (selected === "sent" ? recent.sent.length : 0) ? (
        <Button variant="outline" onClick={() => setLimit(limit + 50)}>{gt`Show more`}</Button>
      ) : null}
    </>
  );
}

function ScheduledRow({
  entry,
  environmentId,
  overview,
}: PageProps & { entry: PingStateEntry<"scheduled"> }) {
  const gt = useGT();
  const { save } = usePingActions(environmentId);
  const { id, updatedAt } = entry;
  const message = entry.value!;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(message.content);
  const [when, setWhen] = useState(() => localTimeInput(message.sendAt));
  const [invalid, setInvalid] = useState(false);
  const sent = message.state === "sent";
  const sending = message.state === "pending" && !!message.eventId;
  const change = (value: PingScheduledMessage | null) =>
    save({ doc: "scheduled", changes: [{ id, value, expectedUpdatedAt: updatedAt }] });
  const hold = () => change({ ...message, holdUntil: Date.now() + 120000 });
  const renew = useEffectEvent(() => {
    void hold();
  });
  const holding = editing && message.state === "pending";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the host's two-minute hold alive only while this editor is mounted.
  useEffect(() => {
    if (!holding) return;
    const timer = setInterval(renew, 60000);
    return () => clearInterval(timer);
  }, [holding]);
  const reschedule = (sendAt: number, content: string) => {
    const { mentions, groupMention, ...body } = editableMessage(message);
    const picked = overview.people.filter((person) => mentions?.includes(person.pubkey));
    const unchanged = content === message.content;
    const remaining = unchanged
      ? mentions
      : mentionedPubkeys(content, picked, overview).filter((key) => mentions?.includes(key));
    const keepGroup =
      groupMention &&
      (unchanged ||
        pingGroupMentionsIn(content, [{ kind: "everyone", handle: groupMention, count: 0 }], picked)
          .length > 0);
    void change({
      ...body,
      state: "pending",
      content,
      sendAt,
      ...(remaining ? { mentions: remaining } : {}),
      ...(keepGroup ? { groupMention } : {}),
    }).then((ok) => {
      if (ok) setEditing(false);
    });
  };
  return (
    <li className="grid gap-2 py-4">
      <div className="flex flex-wrap justify-between gap-1">
        <PingDestinationLink
          overview={overview}
          conversationKey={"g:" + message.groupId}
          rootId={message.rootId}
          messageId={sent ? message.eventId : undefined}
        />
        <span className="text-xs text-muted-foreground">
          {sent && updatedAt - message.sendAt >= 60000 ? gt`Sent late · ` : ""}
          {new Date(sent ? updatedAt : message.sendAt).toLocaleString()}
        </span>
      </div>
      {editing ? (
        <form
          className="grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const at = Date.parse(when);
            if (!(at > Date.now())) setInvalid(true);
            else reschedule(at, text.trim());
          }}
        >
          {holding ? (
            <p className="text-muted-foreground text-sm">{gt`Sending is paused while you edit. If you leave, the saved message resumes within two minutes.`}</p>
          ) : null}
          <Textarea
            aria-label={gt`Message`}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          <Input
            nativeInput
            type="datetime-local"
            aria-label={gt`Send at`}
            value={when}
            onChange={(event) => {
              setWhen(event.target.value);
              setInvalid(false);
            }}
          />
          {invalid ? (
            <p role="alert" className="text-sm text-destructive">{gt`Choose a future time.`}</p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={!text.trim() && !message.attachments.length}
            >{gt`Save changes`}</Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                if (holding) {
                  reschedule(message.sendAt, message.content);
                  return;
                }
                setEditing(false);
                setText(message.content);
                setWhen(localTimeInput(message.sendAt));
                setInvalid(false);
              }}
            >
              {holding ? gt`Discard edits and resume` : gt`Discard edits`}
            </Button>
            <Button
              type="button"
              variant="ghost-muted"
              size="sm"
              onClick={() => void change(null)}
            >{gt`Cancel message`}</Button>
          </div>
        </form>
      ) : (
        <p dir="auto" className="text-sm whitespace-pre-wrap wrap-anywhere">
          {message.content}
        </p>
      )}
      {message.attachments.length ? (
        <p dir="auto" className="text-xs text-muted-foreground">
          {message.attachments.map((a) => a.name).join(", ")}
        </p>
      ) : null}
      {message.state === "failed" ? (
        <p role="alert" className="text-destructive text-sm">
          {message.error ?? gt`No room to send.`}
        </p>
      ) : null}
      {message.retryAt ? (
        <div className="flex flex-wrap items-center gap-2">
          <p
            role="status"
            className="text-muted-foreground text-sm"
          >{gt`Retrying at ${{ time: new Date(message.retryAt).toLocaleTimeString() }}`}</p>
          {message.hostKey === overview.me ? (
            <Button
              variant="ghost-muted"
              size="sm"
              onClick={() => void change(null)}
            >{gt`Cancel message`}</Button>
          ) : null}
        </div>
      ) : sending ? (
        <p role="status" className="text-muted-foreground text-sm">{gt`Sending…`}</p>
      ) : null}
      {!editing && (sent || message.hostKey !== overview.me) ? (
        <div className="flex flex-wrap items-center gap-1">
          {!sent ? (
            <p className="text-muted-foreground text-xs">{gt`Scheduled on another computer. You can remove it if that computer is no longer linked.`}</p>
          ) : null}
          <Button
            variant="ghost-muted"
            size="sm"
            onClick={() => void change(null)}
          >{gt`Remove`}</Button>
        </div>
      ) : !editing && !sending ? (
        <div className="flex flex-wrap gap-1">
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              const open = () => {
                setText(message.content);
                setWhen(localTimeInput(message.sendAt));
                setInvalid(false);
                setEditing(true);
              };
              if (message.state === "failed") open();
              else
                void hold().then((ok) => {
                  if (ok) open();
                });
            }}
          >{gt`Edit`}</Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => reschedule(Date.now(), message.content)}
          >{gt`Send now`}</Button>
          <Button
            variant="ghost-muted"
            size="sm"
            onClick={() => void change(null)}
          >{gt`Cancel message`}</Button>
        </div>
      ) : null}
    </li>
  );
}
