import type {
  TeamRelayChatOverview,
  TeamRelayChatSearchHit,
} from "@t3tools/contracts/teamRelayChat";
import { useGT } from "gt-react";
import { channelTitle, displayName } from "../teamRelayChat.logic";
import { LockIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { TeamRelayAvatar } from "../TeamRelayAvatar";
import { excerptAround, highlightParts, plainSnippet } from "../teamRelaySearch.logic";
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

export function SearchHits({
  resultsId,
  hits,
  overview,
  active,
  setActive,
  jump,
  searched,
}: {
  resultsId?: string;
  hits: readonly TeamRelayChatSearchHit[];
  overview: TeamRelayChatOverview;
  active: number;
  setActive: (index: number) => void;
  jump: (hit: TeamRelayChatSearchHit) => void;
  searched: string;
}) {
  const gt = useGT();
  return (
    <ul id={resultsId} role="listbox" aria-label={gt`Results`} className="grid gap-0.5">
      {hits.map((hit, index) => (
        <li
          id={resultsId ? resultsId + "-" + index : undefined}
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
              <SearchSnippet
                content={
                  hit.message.content ||
                  (resultsId ? hit.message.attachments.map((file) => file.name).join(", ") : "")
                }
                query={searched}
              />
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
