import { json, pattern, type Entry } from "@t3tools/shared/roomEntry";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { UsersIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogHeader,
  DialogDescription,
  DialogTitle,
  DialogPanel,
  DialogPopup,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

const encode = Schema.encodeSync(json);
const decode = Schema.decodeUnknownOption(json);
type Room = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
type Picker = { showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<Room> };
type Props = { latestReply: () => string; onQuote: ((quote: string) => boolean) | undefined };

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

export function MultiplayerRoom({ latestReply, onQuote }: Props) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [room, setRoom] = useState<Room>();
  const [author, setAuthor] = useState("");
  const [draft, setDraft] = useState("");
  const [posts, setPosts] = useState<Awaited<ReturnType<typeof readRoom>>>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [offline, setOffline] = useState(false);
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
    if (!room || busy || !draft.trim() || !author.trim()) return;
    setBusy(true);
    setFailed(false);
    try {
      const body = encode({ author: author.trim(), prompt: draft.trim(), reply: "" });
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
  const reply = open && room && !draft ? latestReply().trim() : "";
  return (
    <>
      <div className="shrink-0 [-webkit-app-region:no-drag]">
        <Button
          variant={room ? "secondary" : "ghost"}
          size="compact"
          title={gt`Multiplayer`}
          aria-label={gt`Multiplayer`}
          onClick={() => setOpen(true)}
        >
          <UsersIcon />
          <span className="hidden lg:inline">{gt`Multiplayer`}</span>
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{room?.name ?? gt`Multiplayer`}</DialogTitle>
            <DialogDescription>{gt`Only posts are shared. Names are unverified. Incoming messages never run an agent.`}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex min-h-0 flex-col gap-3">
              {room ? (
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
                      onClick={() => {
                        setRoom(undefined);
                        setPosts([]);
                        setDraft("");
                        setFailed(false);
                        setOffline(false);
                      }}
                    >{gt`Leave room`}</Button>
                  </div>
                  <Textarea
                    rows={3}
                    aria-label={gt`Message the room`}
                    placeholder={gt`Message the room`}
                    value={draft}
                    maxLength={8192}
                    disabled={busy}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {reply && reply.length <= 8192 && (
                      <Button
                        variant="ghost"
                        onClick={() => setDraft(reply)}
                      >{gt`Review latest reply`}</Button>
                    )}
                    <Button
                      disabled={busy || !draft.trim() || !author.trim()}
                      onClick={() => void post()}
                    >{gt`Post to room`}</Button>
                  </div>
                  <div className="max-h-[38dvh] space-y-2 overflow-y-auto border-t pt-3">
                    {!posts.length && !offline && (
                      <p className="text-sm text-muted-foreground">{gt`No messages yet`}</p>
                    )}
                    {posts.map(({ name, entry }) => (
                      <article key={name} className="rounded-lg bg-muted/50 p-3 text-sm">
                        <div className="flex items-center justify-between gap-2">
                          <bdi className="truncate font-medium">{entry.author}</bdi>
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
              ) : picker ? (
                <>
                  <p className="text-sm">{gt`Choose the same private synced folder as your teammate. Everyone with access can read and change its messages.`}</p>
                  <Button onClick={() => void join()}>{gt`Choose room folder`}</Button>
                </>
              ) : (
                <p>{gt`Open this workspace in Chrome or Edge to choose a room folder.`}</p>
              )}
              {(failed || offline) && (
                <p
                  role="alert"
                  className="text-sm text-destructive"
                >{gt`Action failed. Check folder access or try again.`}</p>
              )}
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
