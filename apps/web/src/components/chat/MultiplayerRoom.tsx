import { useProjectRoom } from "./projectRooms";
import { savedLinks, storeLink, type SavedLink } from "./roomRelay";
import { RenderBadge } from "./RenderJobs";
import { SyncControls } from "./SyncControls";

import { ProjectShare } from "./ProjectShare";
import type { ImportProject } from "./projectLink";
import { json, pattern, type Entry } from "@t3tools/shared/roomEntry";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { UsersIcon, FolderIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogHeader,
  DialogDescription,
  DialogTitle,
  DialogPanel,
  DialogPopup,
} from "../ui/dialog";

import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

const encode = Schema.encodeSync(json);
const decode = Schema.decodeUnknownOption(json);
type Room = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
type Picker = { showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<Room> };
type Props = {
  videoWorkspace?: import("./agentVideo").VideoWorkspace | undefined;
  projectKey?: string;
  importProject?: ImportProject | undefined;
  latestReply: () => string;
  onQuote: ((quote: string) => boolean) | undefined;
};

async function readRoom(room: Room, cache: Map<string, Entry>) {
  const names: string[] = [];
  for await (const handle of room.values()) {
    if (handle.kind === "file" && pattern.test(handle.name)) names.push(handle.name);
  }
  const recent = names.sort().reverse().slice(0, 80);
  const visible = new Set(recent);
  for (const name of cache.keys()) if (!visible.has(name)) cache.delete(name);
  for (const name of recent) {
    if (cache.has(name)) continue;
    const file = await (await room.getFileHandle(name)).getFile();
    if (file.size > 524288) continue;
    const item = decode(await file.text());
    if (item._tag === "Some") cache.set(name, item.value);
  }
  return recent.flatMap((name) => {
    const entry = cache.get(name);
    return entry ? [{ entry, name }] : [];
  });
}

export function MultiplayerRoom({
  videoWorkspace,
  projectKey,
  importProject,
  latestReply,
  onQuote,
}: Props) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [room, setRoom] = useState<Room>();
  const [folderAuthor, setFolderAuthor] = useState("");
  const [draft, setDraft] = useState("");
  const [folderPosts, setPosts] = useState<Awaited<ReturnType<typeof readRoom>>>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);

  const fallback = useId();
  const session = useProjectRoom(projectKey ?? fallback);
  const [links, setLinks] = useState<readonly SavedLink[]>([]);
  const [relay, setRelay] = useState("");
  function reloadLinks() {
    try {
      setLinks(savedLinks(projectKey ?? fallback));
    } catch {
      setFailed(true);
    }
  }
  const { peer, state, outgoing, shared, remote, syncState, setShared } = session;
  const [viewOnly, setViewOnly] = useState(false);
  const files = session.viewer || session.selectedSeat?.viewer ? undefined : peer?.files;
  const pending = session.pending;
  const viewerChoice = (
    <label className="flex items-center gap-2 text-xs">
      <Checkbox checked={viewOnly} onCheckedChange={(value) => setViewOnly(value === true)} />
      {gt`Viewer · chat only, read-only`}
    </label>
  );
  const posts = room ? folderPosts : session.posts;
  const author = room ? folderAuthor : session.author;
  const setAuthor = room ? setFolderAuthor : session.setAuthor;
  const [incoming, setIncoming] = useState("");
  const [stun, setStun] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [copied, setCopied] = useState(false);
  const connected = state === "connected" || state === "reconnecting";
  const active = room || connected;
  function leave() {
    session.leave();
    setIncoming("");
    setInvalid(false);
    setCopied(false);
    setRoom(undefined);
    setPosts([]);
    setDraft("");
    setFailed(false);
    setOffline(false);
  }
  async function start(invite?: string) {
    setInvalid(false);
    setFailed(false);
    try {
      await session.start(stun, invite, viewOnly);
      setIncoming("");
    } catch {
      setInvalid(true);
    }
  }
  async function accept() {
    const current = pending?.peer;
    if (!current) return;
    setInvalid(false);
    try {
      await current.accept(incoming);
      setIncoming("");
    } catch {
      setInvalid(true);
    }
  }
  const picker = (window as Window & Picker).showDirectoryPicker;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow files added by other clients only while the room is visible.
  useEffect(() => {
    if (!open || !room) return;
    let stopped = false;
    let timer: number | undefined;
    const cache = new Map<string, Entry>();
    async function poll(directory: Room) {
      try {
        const next = await readRoom(directory, cache);
        if (stopped) return;
        setPosts((old) =>
          old.length === next.length && old.every((p, i) => p.entry === next[i]?.entry)
            ? old
            : next,
        );
        setOffline(false);
      } catch {
        if (!stopped) setOffline(true);
      }
      if (!stopped) timer = window.setTimeout(() => void poll(directory), 1500);
    }
    void poll(room);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [open, room]);
  async function join() {
    if (!picker) return;
    setFailed(false);
    try {
      setRoom(await picker.call(window, { mode: "readwrite" }));
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setFailed(true);
    }
  }
  async function post() {
    if (!active || busy || !draft.trim() || !author.trim()) return;
    setBusy(true);
    setFailed(false);
    try {
      const entry = { author: author.trim(), prompt: draft.trim(), reply: "" };
      if (!room) {
        session.send(entry);
        setDraft("");
        return;
      }
      const body = encode(entry);
      const file = await room.getFileHandle(SecureRandom.uuidV7Unsafe() + ".turn.json", {
        create: true,
      });
      const writer = await file.createWritable();
      await writer.write(body);
      await writer.close();
      setDraft("");
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const reply = open && active && !draft ? latestReply().trim() : "";
  return (
    <>
      <div className="shrink-0 [-webkit-app-region:no-drag]">
        <Button
          variant={active ? "secondary" : "ghost"}
          size="compact"
          title={gt`Multiplayer`}
          aria-label={gt`Multiplayer`}
          onClick={() => {
            reloadLinks();
            setOpen(true);
          }}
        >
          {session.members.some((m) => m.shared || m.syncState.phase !== "off") ? (
            <FolderIcon />
          ) : (
            <UsersIcon />
          )}
          {session.members.map(
            (member) => !member.viewer && <RenderBadge key={member.id} link={member.peer.files} />,
          )}
          {state === "reconnecting" && <span role="status">{gt`Reconnecting…`}</span>}
          {session.members.some((m) => m.syncState.phase === "conflict") && (
            <span role="alert">{gt`Sync paused`}</span>
          )}
          {syncState.phase === "live" && <span>{gt`Syncing`}</span>}
          <span className="hidden lg:inline">{gt`Multiplayer`}</span>
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              {connected ? gt`Direct chat` : (room?.name ?? gt`Multiplayer`)}
            </DialogTitle>
            <DialogDescription>
              {connected
                ? gt`Names are unverified. Incoming messages never run an agent.`
                : gt`Only posts are shared. Names are unverified. Incoming messages never run an agent.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex min-h-0 flex-col gap-3">
              {session.otherCount > 0 && (
                <Button size="compact" variant="outline" onClick={session.leaveOthers}>
                  {gt`Leave rooms in other projects`} ({session.otherCount})
                </Button>
              )}
              {!room && (session.selectedSeat || links.length > 0) && (
                <details className="rounded-lg border p-2 text-xs">
                  <summary className="cursor-pointer">
                    {gt`Saved connections`} ({links.length})
                  </summary>
                  {links.map((link) => {
                    const current = session.members.some((m) => m.link?.channel === link.channel);
                    const waiting = session.waiting.some((m) => m.channel === link.channel);
                    return (
                      <div className="mt-2 flex flex-wrap items-center gap-1" key={link.channel}>
                        <span className="font-mono">{link.remote.slice(0, 12)}</span>
                        {link.host ? (link.viewer ? gt`Viewer` : gt`Editor`) : gt`Host`}
                        {waiting && gt`Connecting…`}
                        {!current &&
                          !waiting &&
                          (!state || (session.started && session.host && link.host)) && (
                            <Button
                              variant="outline"
                              size="compact"
                              onClick={() => {
                                try {
                                  if (session.started) session.connection?.reconnect(link);
                                  else
                                    void session
                                      .start(link.stun, undefined, link.viewer, link)
                                      .catch(() => setFailed(true));
                                } catch {
                                  setFailed(true);
                                }
                              }}
                            >{gt`Reconnect`}</Button>
                          )}
                        <Button
                          variant="ghost"
                          size="compact"
                          onClick={() => {
                            if (session.connection) session.connection.forget(link);
                            else storeLink(projectKey ?? fallback, link, true);
                            reloadLinks();
                          }}
                        >{gt`Forget`}</Button>
                      </div>
                    );
                  })}
                  {session.selectedSeat && !session.selectedSeat.link && (
                    <>
                      <p className="my-2">
                        {gt`Both people must save the same private relay address. The relay sees network details. Reconnecting restores chat only.`}{" "}
                        #{session.selected}
                      </p>
                      <Input
                        aria-label={gt`Private relay`}
                        placeholder="wss://…"
                        value={relay}
                        onChange={(e) => setRelay(e.target.value)}
                      />
                      <Button
                        size="compact"
                        variant="outline"
                        disabled={!relay.trim()}
                        onClick={() =>
                          void session.connection
                            ?.remember(session.selected, relay)
                            .then(reloadLinks)
                            .catch(() => setFailed(true))
                        }
                      >{gt`Save connection`}</Button>
                    </>
                  )}
                </details>
              )}
              {active ? (
                <>
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label={gt`Display name`}
                      placeholder={gt`Display name`}
                      value={author}
                      disabled={busy}
                      maxLength={64}
                      onChange={(e) => setAuthor(e.target.value)}
                    />
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={leave}
                    >{gt`Leave room`}</Button>
                  </div>
                  {connected && (
                    <p className="text-xs text-muted-foreground">{gt`This room stays connected across projects until you leave or close this window.`}</p>
                  )}
                  {connected && (
                    <div className="space-y-2 rounded-lg border p-2 text-xs">
                      <div className="flex items-center justify-between">
                        <strong>
                          {gt`Participants`} ({session.count})
                        </strong>
                        <span>
                          {session.host ? gt`Host` : session.viewer ? gt`Viewer` : gt`Editor`} #
                          {session.self}
                        </span>
                      </div>
                      {session.host && (
                        <>
                          {session.members.map((member) => (
                            <div
                              key={member.id}
                              className="flex items-center justify-between gap-1"
                            >
                              <Button
                                size="compact"
                                variant={member.id === session.selected ? "secondary" : "ghost"}
                                aria-pressed={member.id === session.selected}
                                onClick={() => session.select(member.id)}
                              >
                                {member.viewer ? gt`Viewer` : gt`Editor`} #{member.id}
                                <bdi className="max-w-24 truncate">
                                  {
                                    session.posts.find((post) => post.member === member.id)?.entry
                                      .author
                                  }
                                </bdi>
                                {member.state === "reconnecting" && gt`Reconnecting…`}
                                {member.shared || member.remote ? <FolderIcon /> : null}
                                {member.syncState.phase === "conflict" && gt`Sync paused`}
                                {!member.viewer && <RenderBadge link={member.peer.files} />}
                              </Button>
                              <Button
                                size="compact"
                                variant="ghost"
                                onClick={() => {
                                  session.remove(member.id);
                                  reloadLinks();
                                }}
                              >{gt`Remove`}</Button>
                            </div>
                          ))}
                          {pending ? (
                            <div className="space-y-2">
                              {pending.viewer ? gt`Viewer` : gt`Editor`} #{pending.id}
                              {outgoing ? (
                                <>
                                  <Textarea
                                    rows={2}
                                    readOnly
                                    aria-label={gt`Connection code`}
                                    value={outgoing}
                                    onFocus={(e) => e.currentTarget.select()}
                                  />
                                  <Button
                                    size="compact"
                                    variant="outline"
                                    onClick={async () => {
                                      try {
                                        await navigator.clipboard.writeText(outgoing);
                                        setCopied(true);
                                      } catch {
                                        setCopied(false);
                                      }
                                    }}
                                  >
                                    {copied ? gt`Copied` : gt`Copy code`}
                                  </Button>
                                  <Input
                                    maxLength={32768}
                                    aria-label={gt`Paste reply`}
                                    placeholder={gt`Paste reply`}
                                    value={incoming}
                                    onChange={(e) => {
                                      setIncoming(e.target.value);
                                      setInvalid(false);
                                    }}
                                  />
                                  <Button
                                    size="compact"
                                    disabled={!incoming.trim()}
                                    onClick={() => void accept()}
                                  >{gt`Connect`}</Button>
                                </>
                              ) : (
                                gt`Connecting…`
                              )}
                              <Button
                                size="compact"
                                variant="ghost"
                                onClick={() => session.remove(pending.id)}
                              >{gt`Cancel`}</Button>
                              {invalid && <p role="alert">{gt`Invalid or mismatched code.`}</p>}
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center justify-between gap-1">
                              {viewerChoice}
                              <Button
                                size="compact"
                                variant="outline"
                                onClick={() => {
                                  setInvalid(false);
                                  setIncoming("");
                                  setCopied(false);
                                  try {
                                    session.invite(viewOnly);
                                  } catch {
                                    setFailed(true);
                                  }
                                }}
                              >{gt`Invite another person`}</Button>
                            </div>
                          )}
                          {session.selectedSeat && !session.selectedSeat.viewer && (
                            <p>
                              {gt`Files and sync apply only to the selected participant.`} #
                              {session.selected}
                            </p>
                          )}
                        </>
                      )}
                      <div className="flex flex-wrap gap-2 font-mono text-muted-foreground">
                        {session.people.map((person) => (
                          <span key={person.member}>
                            #{person.member} · {person.deviceKey.slice(0, 12)}{" "}
                            {person.typing && "…"}
                          </span>
                        ))}
                      </div>
                      <p>{gt`Posts go to everyone currently in the room.`}</p>
                    </div>
                  )}
                  {connected && files && (
                    <SyncControls
                      key={`sync-${session.selected}`}
                      state={syncState}
                      getSync={() => peer?.sync}
                    />
                  )}
                  {connected && files && (
                    <ProjectShare
                      key={`share-${session.selected}`}
                      videoWorkspace={videoWorkspace}
                      onStaged={() => setOpen(false)}
                      importProject={importProject}
                      link={files}
                      shared={shared}
                      onShare={(name) => {
                        if (!name) peer?.sync.stop();
                        setShared(name);
                      }}
                      remote={remote}
                    />
                  )}
                  {(room || !session.viewer) && (
                    <>
                      <Textarea
                        rows={3}
                        aria-label={gt`Message the room`}
                        placeholder={gt`Message the room`}
                        value={draft}
                        maxLength={8192}
                        disabled={busy}
                        onBlur={() => session.connection?.typing(false)}
                        onChange={(e) => {
                          setDraft(e.target.value);
                          session.connection?.typing(Boolean(e.target.value));
                        }}
                      />
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        {reply && reply.length <= 8192 && (
                          <Button
                            variant="ghost"
                            onClick={() => setDraft(reply)}
                          >{gt`Review latest reply`}</Button>
                        )}
                        <Button
                          disabled={
                            busy || !draft.trim() || !author.trim() || (!room && session.count < 2)
                          }
                          onClick={() => void post()}
                        >{gt`Post to room`}</Button>
                      </div>
                    </>
                  )}
                  <div className="max-h-[38dvh] space-y-2 overflow-y-auto border-t pt-3">
                    {!posts.length && !offline && (
                      <p className="text-sm text-muted-foreground">{gt`No messages yet`}</p>
                    )}
                    {posts.map(({ name, entry }, index) => (
                      <article key={name} className="rounded-lg bg-muted/50 p-3 text-sm">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 gap-2">
                            {!room && <span>#{session.posts[index]?.member}</span>}
                            <bdi className="truncate font-medium">{entry.author}</bdi>
                          </div>
                          {onQuote && (
                            <Button
                              variant="ghost"
                              size="compact"
                              onClick={() => {
                                const quote = [entry.prompt, entry.reply]
                                  .filter(Boolean)
                                  .join("\n")
                                  .split("\n")
                                  .map((line) => "> " + line)
                                  .join("\n");
                                if (onQuote("\n" + quote + "\n")) setOpen(false);
                                else setFailed(true);
                              }}
                            >{gt`Quote in draft`}</Button>
                          )}
                        </div>
                        <p className="whitespace-pre-wrap wrap-anywhere" dir="auto">
                          {entry.prompt}
                        </p>
                        {entry.reply && (
                          <p
                            className="mt-2 whitespace-pre-wrap border-t pt-2 wrap-anywhere"
                            dir="auto"
                          >
                            {entry.reply}
                          </p>
                        )}
                      </article>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  {!state && (
                    <>
                      <p className="text-sm">{gt`Share codes privately. They contain network details and expire after five minutes.`}</p>
                      <label className="flex items-center gap-2 text-xs text-muted-foreground">
                        <Checkbox
                          checked={stun}
                          onCheckedChange={(value) => setStun(value === true)}
                        />
                        {gt`Use Google STUN for different networks`}
                      </label>
                      {viewerChoice}
                      <Button onClick={() => void start()}>{gt`Create invite`}</Button>
                    </>
                  )}
                  {(state === "preparing" || state === "connecting") && (
                    <p role="status">{gt`Connecting…`}</p>
                  )}
                  {state === "ended" && (
                    <p role="status">{gt`Connection ended. Start a new invite to reconnect.`}</p>
                  )}
                  {outgoing && (
                    <>
                      <p className="text-sm">
                        {state === "invite"
                          ? gt`Send this invite to your teammate, then paste their reply below.`
                          : gt`Send this reply to the host and wait for them to connect.`}
                      </p>
                      <Textarea
                        rows={2}
                        readOnly
                        aria-label={gt`Connection code`}
                        value={outgoing}
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <Button
                        onClick={async (e) => {
                          const field = e.currentTarget.parentElement?.querySelector("textarea");
                          try {
                            await navigator.clipboard.writeText(outgoing);
                            setCopied(true);
                          } catch {
                            field?.select();
                          }
                        }}
                      >
                        {copied ? gt`Copied` : gt`Copy code`}
                      </Button>
                    </>
                  )}
                  {(!state || state === "invite") && (
                    <div className="flex items-center gap-2">
                      <Input
                        maxLength={32768}
                        aria-label={state ? gt`Paste reply` : gt`Paste invite`}
                        placeholder={state ? gt`Paste reply` : gt`Paste invite`}
                        value={incoming}
                        onChange={(e) => {
                          setIncoming(e.target.value);
                          setInvalid(false);
                        }}
                      />
                      <Button
                        variant="outline"
                        disabled={!incoming.trim()}
                        onClick={() => (state ? void accept() : void start(incoming))}
                      >
                        {state ? gt`Connect` : gt`Join room`}
                      </Button>
                    </div>
                  )}
                  {invalid && (
                    <p
                      role="alert"
                      className="text-sm text-destructive"
                    >{gt`Invalid or mismatched code.`}</p>
                  )}
                  {state ? (
                    <Button variant="ghost" onClick={leave}>{gt`Back`}</Button>
                  ) : picker ? (
                    <>
                      <p className="border-t pt-3 text-xs text-muted-foreground">{gt`Choose the same private synced folder as your teammate. Everyone with access can read and change its messages.`}</p>
                      <Button
                        variant="outline"
                        onClick={() => void join()}
                      >{gt`Choose room folder`}</Button>
                    </>
                  ) : (
                    <p>{gt`Open this workspace in Chrome or Edge to choose a room folder.`}</p>
                  )}
                </>
              )}
              {(failed || offline) && (
                <p role="alert" className="text-sm text-destructive">
                  {state
                    ? gt`Please try again.`
                    : gt`Action failed. Check folder access or try again.`}
                </p>
              )}
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
