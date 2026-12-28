import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TeamRelayChatOverview,
  TeamRelayChatSearchHit,
} from "@t3tools/contracts/teamRelayChat";
import { T, useGT } from "gt-react";
import { LockIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { TeamRelayAvatar } from "./TeamRelayAvatar";
import { channelTitle, displayName } from "./teamRelayChat.logic";
import { excerptAround, highlightParts, plainSnippet } from "./teamRelaySearch.logic";
import { useTeamRelayChatAction } from "./useTeamRelayChatAction";

const DEBOUNCE_MS = 200;

/**
 * Messaging search (Mod+F while Messaging is open). The relay searches only what this person
 * may read; scoping goes in the request's fields, never in the query text.
 */
export function TeamRelaySearchDialog({
  environmentId,
  overview,
  currentGroupId,
  initialQuery = "",
  onClose,
  onJump,
}: {
  readonly environmentId: EnvironmentId;
  readonly overview: TeamRelayChatOverview;
  /** The channel on screen, offered as a scope. */
  readonly currentGroupId: string | null;
  readonly initialQuery?: string;
  readonly onClose: () => void;
  readonly onJump: (groupId: string, messageId: string) => void;
}) {
  const gt = useGT();
  const { act, failure, busy } = useTeamRelayChatAction(environmentId);
  const [query, setQuery] = useState(initialQuery);
  const [here, setHere] = useState(currentGroupId !== null && initialQuery.trim() === "");
  const [hits, setHits] = useState<ReadonlyArray<TeamRelayChatSearchHit> | null>(null);
  const [searched, setSearched] = useState("");
  const [active, setActive] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Cancel the pending relay search when the dialog closes.
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const search = async (text: string, scoped: boolean) => {
    if (timer.current !== null) clearTimeout(timer.current);
    const trimmed = text.trim();
    if (trimmed === "") {
      setHits(null);
      return;
    }
    const result = await act({
      _tag: "search",
      search: {
        query: trimmed,
        limit: 50,
        ...(scoped && currentGroupId !== null ? { groupIds: [currentGroupId] } : {}),
      },
    });
    setSearched(trimmed);
    setActive(0);
    setHits(result?.found ?? []);
  };
  const schedule = (text: string, scoped: boolean) => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => void search(text, scoped), DEBOUNCE_MS);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fires the server search when opened with a pre-filled query from the sidebar search row
  useEffect(() => {
    const trimmed = initialQuery.trim();
    if (trimmed === "") return;
    let cancelled = false;
    void act({ _tag: "search", search: { query: trimmed, limit: 50 } }).then((result) => {
      if (cancelled) return;
      setSearched(trimmed);
      setActive(0);
      setHits(result?.found ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [act, initialQuery]);

  const jump = (hit: TeamRelayChatSearchHit) => {
    onJump(hit.groupId, hit.message.id);
    onClose();
  };
  const channelName = (groupId: string) => {
    const channel = overview.channels.find((c) => c.groupId === groupId);
    if (!channel) return groupId;
    const title = channelTitle(channel, overview);
    return channel.kind === "public" ? `#${title}` : title;
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Search Messaging</T>
          </DialogTitle>
          <DialogDescription>
            <T>Searches the channels and DMs you can read. Confidential DMs aren't searched.</T>
          </DialogDescription>
          <Input
            autoFocus
            className="mt-2"
            aria-label={gt`Search messages`}
            placeholder={gt`Search messages`}
            value={query}
            maxLength={256}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              schedule(event.currentTarget.value, here);
            }}
            onKeyDown={(event) => {
              const list = hits ?? [];
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                if (list.length === 0) return;
                event.preventDefault();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setActive((active + step + list.length) % list.length);
              } else if (event.key === "Enter") {
                event.preventDefault();
                const hit = list[active];
                if (hit && searched === query.trim()) jump(hit);
                else void search(query, here);
              }
            }}
          />
          {currentGroupId !== null ? (
            <label className="flex items-center gap-2 text-sm">
              <Switch
                size="sm"
                checked={here}
                onCheckedChange={(checked) => {
                  setHere(checked);
                  schedule(query, checked);
                }}
              />
              {gt`Only in ${{ channel: channelName(currentGroupId) }}`}
            </label>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-3">
            {failure ? (
              <p className="text-destructive text-sm" role="alert">
                {failure}
              </p>
            ) : busy ? (
              <p className="text-messaging-muted text-sm" role="status">
                {gt`Searching…`}
              </p>
            ) : hits !== null && hits.length === 0 ? (
              <p className="text-messaging-muted text-sm" role="status">
                {gt`No messages matched "${{ query: searched }}" in conversations you can see.`}
              </p>
            ) : null}
            {hits !== null && hits.length > 0 ? (
              <ul role="listbox" aria-label={gt`Results`} className="grid gap-0.5">
                {hits.map((hit, index) => (
                  <li
                    key={`${hit.groupId}:${hit.message.id}`}
                    role="option"
                    aria-selected={index === active}
                  >
                    <button
                      type="button"
                      className={cn(
                        "flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                        index === active && "bg-messaging-selected",
                      )}
                      onPointerMove={() => setActive(index)}
                      onClick={() => jump(hit)}
                    >
                      <TeamRelayAvatar
                        pubkey={hit.message.author}
                        people={overview.people}
                        size={24}
                        surface="elevated"
                        className="mt-0.5"
                      />
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <span className="flex min-w-0 items-baseline gap-2 text-messaging-muted text-xs">
                          <span className="truncate font-semibold text-foreground text-sm">
                            {displayName(hit.message.author, overview.people)}
                          </span>
                          <ChannelLabel overview={overview} groupId={hit.groupId} />
                          <time className="ml-auto shrink-0 tabular-nums">
                            {resultTime(hit.message.createdAt)}
                          </time>
                        </span>
                        <SearchSnippet content={hit.message.content} query={searched} />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}

/** "#design" for a channel, a lock for a private one, and the DM's people for a DM. */
function ChannelLabel({
  overview,
  groupId,
}: {
  readonly overview: TeamRelayChatOverview;
  readonly groupId: string;
}) {
  const channel = overview.channels.find((c) => c.groupId === groupId);
  if (!channel) return <span className="truncate">{groupId}</span>;
  const title = channelTitle(channel, overview);
  if (channel.kind === "private") {
    return (
      <span className="flex min-w-0 items-center gap-0.5">
        <LockIcon aria-hidden className="size-3 shrink-0" />
        <span className="truncate">{title}</span>
      </span>
    );
  }
  return <span className="truncate">{channel.kind === "public" ? `#${title}` : title}</span>;
}

/** Plain text with markdown stripped, starting near the first match, matches marked. */
function SearchSnippet({ content, query }: { readonly content: string; readonly query: string }) {
  const text = excerptAround(plainSnippet(content), query);
  return (
    <span className="line-clamp-2 text-foreground text-sm">
      {highlightParts(text, query).map((part, index) =>
        part.match ? (
          <mark
            // oxlint-disable-next-line react/no-array-index-key -- parts are a pure split of one string
            key={index}
            data-search-match
            className="rounded-xs bg-warning/24 font-semibold text-foreground"
          >
            {part.text}
          </mark>
        ) : (
          part.text
        ),
      )}
    </span>
  );
}

function resultTime(seconds: number) {
  const date = new Date(seconds * 1000);
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  });
}
