import { roomTurn, type RoomProjection } from "@t3tools/client-runtime/project-conversation";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState, useImperativeHandle, type Ref } from "react";
import { Checkbox } from "../ui/checkbox";
import { Button } from "../ui/button";
import { useProjectRoom } from "./projectRooms";
import { ConversationArchive, type ArchiveTarget } from "./ConversationArchive";

type Props = {
  shareNextTurn?: Ref<((messageId: string) => void) | null>;
  archive?: ArchiveTarget | undefined;
  projectKey: string;
  projection: RoomProjection | null;
  quote?: ((text: string) => boolean) | undefined;
};
type Room = ReturnType<typeof useProjectRoom>;
type Connection = NonNullable<Room["connection"]>;
type Turn = NonNullable<ReturnType<typeof roomTurn>>;

function quoted(text: string) {
  return (
    "\n" +
    text
      .split("\n")
      .map((line) => "> " + line)
      .join("\n") +
    "\n"
  );
}

function recentContext(posts: Room["posts"]) {
  const excerpts: string[] = [];
  let size = 0;
  for (const { entry, member } of posts.slice(0, 8)) {
    const body = [entry.prompt, entry.reply].filter(Boolean).join("\n");
    const excerpt = quoted(`#${member} ${entry.author}\n${body}`);
    if (size + excerpt.length > 32768 && excerpts.length) break;
    size += excerpt.length;
    excerpts.unshift(excerpt);
  }
  return excerpts.join("\n");
}

function startShare(connection: Connection, author: string, initial: Turn) {
  const id = SecureRandom.uuidV4Unsafe();
  let last = initial;
  let ended = false;
  function publish(next: Turn) {
    if (ended) return;
    connection.send(
      { author, prompt: initial.prompt, reply: "" },
      { id, reply: next.reply, state: next.state },
    );
    last = next;
    ended = next.state !== "live";
  }
  publish(initial);
  return {
    runId: initial.runId,
    update(next: Turn | undefined) {
      if (!next || next.prompt !== initial.prompt) publish({ ...last, state: "stopped" });
      else if (next.reply !== last.reply || next.state !== last.state) publish(next);
      return ended;
    },
    stop() {
      try {
        publish({ ...last, state: "stopped" });
      } catch {
        /* The room may already be closed. */
      }
    },
  };
}

export function SharedConversation(props: Props) {
  const room = useProjectRoom(props.projectKey);
  if (!room.connection || !room.started || room.count < 2) return null;
  return <Panel key={room.connection.id} {...props} room={room} connection={room.connection} />;
}

function Panel({
  shareNextTurn,
  archive,
  room,
  connection,
  projection,
  quote,
}: Props & { room: Room; connection: Connection }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [review, setReview] = useState<string>();
  const [sharing, setSharing] = useState<ReturnType<typeof startShare>>();
  const [failed, setFailed] = useState(false);
  const [armed, setArmed] = useState(false);
  const [follow, setFollow] = useState<string>();
  const shareable = Boolean(projection && !room.viewer && !sharing && !review && !follow);
  useImperativeHandle<((id: string) => void) | null, ((id: string) => void) | null>(
    shareNextTurn,
    () =>
      armed && shareable
        ? (id: string) => {
            setArmed(false);
            setFollow(id);
          }
        : null,
    [armed, shareable],
  );
  const author = room.author.trim() || (room.host ? gt`Host` : gt`Editor`);
  const publishConfirmed = useEffectEvent(() => {
    const runId = projection?.runs.findLast((run) => run.userMessageId === follow)?.id;
    if (!runId) return;
    setFollow(undefined);
    const turn = roomTurn(projection, runId);
    if (!turn || room.viewer) {
      setFailed(true);
      return;
    }
    try {
      const stream = startShare(connection, author, turn);
      if (turn.state === "live") setSharing(stream);
      setExpanded(true);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Publish only the acknowledged local send once its run appears in the server projection.
  useEffect(() => {
    if (!follow) return;
    const timer = window.setInterval(publishConfirmed, 400);
    return () => window.clearInterval(timer);
  }, [follow]);
  const latest = !room.viewer && !sharing && projection?.runs.at(-1);
  const preview = review && !room.viewer ? roomTurn(projection, review) : undefined;
  const tick = useEffectEvent(() => {
    if (!sharing) return;
    try {
      if (sharing.update(roomTurn(projection, sharing.runId))) setSharing(undefined);
    } catch {
      setFailed(true);
      setSharing(undefined);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Coalesce provider deltas before sending them over WebRTC.
  useEffect(() => {
    if (!sharing) return;
    const timer = window.setInterval(tick, 400);
    return () => {
      window.clearInterval(timer);
      sharing.stop();
    };
  }, [sharing]);
  const newest = room.posts[0];
  return (
    <section
      className="mb-2 rounded-xl border bg-background p-2 text-xs"
      aria-label={gt`Shared conversation`}
    >
      <div className="flex flex-wrap items-center justify-between gap-1">
        <Button
          size="compact"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {gt`Shared conversation`} ({room.count}) · {room.posts.length}
          {room.people
            .filter((p) => p.typing && p.member !== room.self)
            .map((p) => (
              <span key={p.member}>#{p.member} …</span>
            ))}
        </Button>
        {sharing ? (
          <Button
            variant="outline"
            size="compact"
            onClick={() => {
              sharing.stop();
              setSharing(undefined);
            }}
          >{gt`Stop sharing turn`}</Button>
        ) : latest && !review && !armed && !follow ? (
          <Button
            variant="outline"
            size="compact"
            onClick={() => {
              setReview(latest.id);
              setFailed(false);
            }}
          >{gt`Review latest turn`}</Button>
        ) : null}
      </div>
      {shareNextTurn && shareable && (
        <label className="flex items-center gap-2 px-2 py-1">
          <Checkbox checked={armed} onCheckedChange={(v) => setArmed(v === true)} />
          {gt`Share my next prompt and live reply with everyone`}
        </label>
      )}
      {follow && (
        <Button
          size="compact"
          variant="ghost"
          onClick={() => setFollow(undefined)}
        >{gt`Stop sharing turn`}</Button>
      )}
      {review && (
        <div className="space-y-2 border-t p-2">
          {preview ? (
            <>
              <p className="max-h-24 overflow-auto whitespace-pre-wrap wrap-anywhere">
                {preview.prompt}
                {preview.reply && "\n\n" + preview.reply}
              </p>
              <p className="text-muted-foreground">{gt`Everyone in the room will see this prompt and reply, including new text until the turn ends. Attachments stay private. Replies stop at 8,192 characters.`}</p>
              <Button
                size="compact"
                onClick={() => {
                  try {
                    const stream = startShare(connection, author, preview);
                    if (preview.state === "live") setSharing(stream);
                    setExpanded(true);
                    setReview(undefined);
                    setFailed(false);
                  } catch {
                    setFailed(true);
                  }
                }}
              >{gt`Share this turn`}</Button>
            </>
          ) : (
            <p>{gt`This turn has no shareable prompt or exceeds the text limit.`}</p>
          )}
          <Button
            size="compact"
            variant="ghost"
            onClick={() => setReview(undefined)}
          >{gt`Cancel`}</Button>
        </div>
      )}
      {failed && <p role="alert">{gt`Could not update the shared conversation or draft.`}</p>}
      {expanded ? (
        <div className="max-h-[28dvh] space-y-2 overflow-y-auto border-t pt-2">
          {archive && <ConversationArchive target={archive} room={room} />}
          {!newest && <p>{gt`No messages yet`}</p>}
          {quote && room.posts.length > 1 && (
            <Button
              size="compact"
              variant="outline"
              onClick={() => setFailed(!quote(recentContext(room.posts)))}
            >{gt`Quote recent conversation in draft`}</Button>
          )}
          {room.posts.map(({ name, entry, member, turn, deviceKey }) => (
            <article key={name} className="rounded-lg bg-muted/50 p-2">
              <div className="flex items-center gap-2">
                <span>
                  #{member}
                  {deviceKey && " · " + deviceKey.slice(0, 8)}
                </span>
                <bdi className="truncate font-medium">{entry.author}</bdi>
                {turn && (
                  <span className="text-muted-foreground">
                    {turn.state === "live"
                      ? gt`Live reply`
                      : turn.state === "done"
                        ? gt`Agent reply`
                        : gt`Sharing stopped`}
                  </span>
                )}
                {quote && (
                  <Button
                    variant="ghost"
                    size="compact"
                    onClick={() => {
                      setFailed(
                        !quote(quoted([entry.prompt, entry.reply].filter(Boolean).join("\n"))),
                      );
                    }}
                  >{gt`Quote in draft`}</Button>
                )}
              </div>
              <p className="whitespace-pre-wrap wrap-anywhere" dir="auto">
                {entry.prompt}
              </p>
              {entry.reply && (
                <p className="mt-1 whitespace-pre-wrap border-t pt-1 wrap-anywhere" dir="auto">
                  {entry.reply}
                </p>
              )}
            </article>
          ))}
        </div>
      ) : (
        newest && (
          <p className="truncate px-2 text-muted-foreground">
            #{newest.member} <bdi>{newest.entry.author}</bdi> ·{" "}
            {newest.entry.reply.slice(-120) || newest.entry.prompt}
          </p>
        )
      )}
    </section>
  );
}
