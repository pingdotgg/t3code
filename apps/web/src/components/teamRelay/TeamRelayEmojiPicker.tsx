import { useGT } from "gt-react";
import {
  AppleIcon,
  FlagIcon,
  HandIcon,
  HeartIcon,
  LeafIcon,
  LightbulbIcon,
  PlaneIcon,
  SmileIcon,
  TrophyIcon,
  type LucideIcon,
} from "lucide-react";
import { useId, useState } from "react";

import { PingEmojiGlyph, usePingEmoji } from "./ping/PingEmojiAdminImages";
import { pingEmojiMatches } from "@t3tools/client-runtime/state/ping-emoji";
import { cn } from "~/lib/utils";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { emojiByCategory, emojiMatches, type TeamRelayEmojiCategory } from "./teamRelayEmoji";

const CATEGORY_ICONS: ReadonlyArray<readonly [TeamRelayEmojiCategory, LucideIcon]> = [
  ["smileys", SmileIcon],
  ["people", HandIcon],
  ["nature", LeafIcon],
  ["food", AppleIcon],
  ["travel", PlaneIcon],
  ["activities", TrophyIcon],
  ["objects", LightbulbIcon],
  ["symbols", HeartIcon],
  ["flags", FlagIcon],
];

/** The picker inside a popover: search, category tabs, a grid and a preview of the hovered emoji. */
export function TeamRelayEmojiPicker({
  onPick,
  pickLabel,
}: {
  readonly onPick: (emoji: string) => void;
  /** The accessible name of each emoji button, e.g. "React with 👍". */
  readonly pickLabel: (emoji: string) => string;
}) {
  const gt = useGT();
  const gridId = useId();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<TeamRelayEmojiCategory>("smileys");
  const [previewed, setPreviewed] = useState<string | null>(null);
  const names: Record<TeamRelayEmojiCategory, string> = {
    smileys: gt`Smileys & emotion`,
    people: gt`People & body`,
    nature: gt`Animals & nature`,
    food: gt`Food & drink`,
    travel: gt`Travel & places`,
    activities: gt`Activities`,
    objects: gt`Objects`,
    symbols: gt`Symbols`,
    flags: gt`Flags`,
  };
  const searching = query.trim() !== "";
  const catalog = usePingEmoji();
  const custom = searching || category === "smileys" ? pingEmojiMatches(catalog, query, 72) : [];
  const builtins = searching
    ? emojiMatches(query.trim(), 72)
    : (emojiByCategory().get(category) ?? []);
  const shown = custom.length
    ? [...custom, ...builtins.filter((b) => !custom.some((c) => c.alias === b.alias))]
    : builtins;
  // The hovered or focused emoji, else the first: tinted in the grid, shown in the footer, and what Enter picks.
  const preview = shown.find((item) => item.alias === previewed) ?? shown[0] ?? null;

  return (
    <div className="grid gap-2">
      <Input
        size="sm"
        aria-label={gt`Search emoji`}
        placeholder={gt`Search emoji`}
        value={query}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setPreviewed(null);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && preview) {
            event.preventDefault();
            onPick(preview.emoji);
          }
        }}
      />
      <div
        role="tablist"
        aria-label={gt`Emoji categories`}
        className="flex justify-between border-b"
      >
        {CATEGORY_ICONS.map(([id, Icon]) => {
          const selected = !searching && id === category;
          return (
            <SharedTooltipTrigger
              key={id}
              variant="inverted"
              label={names[id]}
              render={
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  aria-controls={gridId}
                  aria-label={names[id]}
                  className={cn(
                    "-mb-px inline-flex size-8 items-center justify-center border-transparent border-b-2 text-messaging-muted outline-none hover:text-foreground focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    selected && "border-primary text-foreground",
                  )}
                  onClick={() => {
                    setQuery("");
                    setCategory(id);
                    setPreviewed(null);
                  }}
                />
              }
            >
              <Icon aria-hidden className="size-4" />
            </SharedTooltipTrigger>
          );
        })}
      </div>
      <div
        id={gridId}
        role="tabpanel"
        aria-label={searching ? gt`Search results` : names[category]}
        className="h-61 overflow-y-auto"
      >
        <p className="px-1 pb-1 font-medium text-messaging-muted text-xs">
          {searching ? gt`Search results` : names[category]}
        </p>
        {shown.length === 0 ? (
          <p className="px-1 py-6 text-center text-messaging-muted text-sm">{gt`No emoji found`}</p>
        ) : (
          <div className="grid grid-cols-9">
            {shown.map((item) => (
              <button
                key={item.alias}
                type="button"
                aria-label={pickLabel(item.emoji)}
                className={cn(
                  "inline-flex size-8 items-center justify-center rounded-md text-xl leading-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  item.alias === preview?.alias && "bg-messaging-selected",
                )}
                onPointerEnter={() => setPreviewed(item.alias)}
                onFocus={() => setPreviewed(item.alias)}
                onClick={() => onPick(item.emoji)}
              >
                <PingEmojiGlyph text={item.emoji} />
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="flex h-9 items-center gap-2 border-t px-1 pt-2" aria-hidden>
        {preview ? (
          <>
            <span className="text-2xl leading-none">
              <PingEmojiGlyph text={preview.emoji} />
            </span>
            <span className="truncate font-medium text-messaging-muted text-xs">
              :{preview.alias}:
            </span>
          </>
        ) : null}
      </div>
    </div>
  );
}
