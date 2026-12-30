import type { TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";
import { createContext, useContext, useState } from "react";

import { cn } from "~/lib/utils";
import { BotAvatar } from "../bots/botPresentation";
import {
  avatarFill,
  distinctPeople,
  initialsFor,
  personKey,
  personOf,
  personPicture,
} from "./teamRelayAvatar.logic";

export type TeamRelayAvatarSize = 20 | 24 | 32 | 36 | 72;
/** Faces inside a group avatar, about 70% of its footprint. */
type FaceSize = TeamRelayAvatarSize | 14 | 16 | 48;
export type TeamRelayPresence = "online" | "away" | "dnd" | "offline";

/** Radii near 22% of the side, kept on the radius scale. */
const SIZE_CLASSES: Record<FaceSize, string> = {
  14: "size-3.5 rounded-xs text-[0.5rem]",
  16: "size-4 rounded-sm text-[0.5625rem]",
  20: "size-5 rounded-sm text-3xs",
  24: "size-6 rounded-md text-2xs",
  32: "size-8 rounded-lg text-xs",
  36: "size-9 rounded-lg text-sm",
  48: "size-12 rounded-xl text-lg",
  72: "size-18 rounded-2xl text-2xl",
};

const PRESENCE_CLASSES: Record<TeamRelayPresence, string> = {
  online: "bg-success",
  away: "bg-warning",
  dnd: "bg-destructive",
  offline: "border border-muted-foreground/70",
};

/** Org-directory (TruSphere) photos by person, from the people provider; none outside it. */
export const TeamRelayPhotosContext = createContext<
  ((pubkey: string) => string | undefined) | null
>(null);

/** URLs that failed once; every later avatar for them shows initials without asking again. */
const failedPictures = new Set<string>();

export const rememberFailedPicture = (url: string) => failedPictures.add(url);
export const isFailedPicture = (url: string) => failedPictures.has(url);

/**
 * A person or bot in Messaging: their profile picture, or initials on their own calm tint.
 * Picture and colour come from the person, not the key, so every device of theirs looks the same.
 */
export function TeamRelayAvatar({
  pubkey,
  people,
  size,
  presence,
  ring = false,
  surface = "background",
  picture: pictureOverride,
  className,
}: {
  readonly pubkey: string;
  readonly people: ReadonlyArray<TeamRelayChatPerson>;
  readonly size: FaceSize;
  readonly presence?: TeamRelayPresence | undefined;
  /** A background-coloured ring, for avatars that overlap in a stack. */
  readonly ring?: boolean;
  /** The surface behind the avatar, so rings and the presence dot cut out cleanly. */
  readonly surface?: "background" | "sidebar" | "elevated" | undefined;
  /** A photo from the org directory, used before the relay profile's. */
  readonly picture?: string | null | undefined;
  readonly className?: string | undefined;
}) {
  const ringColor =
    surface === "sidebar"
      ? "ring-sidebar"
      : surface === "elevated"
        ? "ring-messaging-elevated"
        : "ring-background";
  const person = personOf(pubkey, people);
  const photoOf = useContext(TeamRelayPhotosContext);
  const picture = pictureOverride ?? photoOf?.(pubkey) ?? personPicture(pubkey, people);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showPicture =
    picture !== undefined && failedUrl !== picture && !failedPictures.has(picture);
  const frame = cn(
    "relative inline-flex shrink-0 select-none items-center justify-center",
    SIZE_CLASSES[size],
    ring && [size >= 48 ? "ring-3" : "ring-2", ringColor],
    className,
  );
  const dot = presence ? (
    <span
      data-presence-dot={presence}
      className={cn(
        "absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-2",
        ringColor,
        size >= 36 && "size-2.5",
        size >= 72 && "-right-1 -bottom-1 size-4 ring-4",
        PRESENCE_CLASSES[presence],
        presence === "offline" &&
          (surface === "sidebar"
            ? "bg-sidebar"
            : surface === "elevated"
              ? "bg-messaging-elevated"
              : "bg-background"),
      )}
    />
  ) : null;

  if (person?.bot && !showPicture) {
    return (
      <span data-dm-avatar="bot" aria-hidden className={frame}>
        <BotAvatar
          seed={personKey(pubkey, people)}
          size="xs"
          animated={false}
          className="size-full rounded-[inherit]"
        />
        {dot}
      </span>
    );
  }
  return (
    <span
      data-dm-avatar={person?.bot ? "bot" : "person"}
      data-person={personKey(pubkey, people)}
      aria-hidden
      className={cn(frame, !showPicture && ["font-semibold", avatarFill(pubkey, people)])}
    >
      {showPicture ? (
        <img
          src={picture}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          referrerPolicy="no-referrer"
          className="size-full rounded-[inherit] bg-muted object-cover"
          onError={() => {
            failedPictures.add(picture);
            setFailedUrl(picture);
          }}
        />
      ) : (
        [...initialsFor(person?.displayName ?? pubkey.slice(0, 2))]
          .slice(0, size <= 16 ? 1 : 2)
          .join("")
      )}
      {dot}
    </span>
  );
}

/**
 * Up to `max` distinct people, one per person even across their device keys. They overlap only
 * by their background-coloured rings, so no face or initials is cut.
 */
export function TeamRelayAvatarStack({
  pubkeys,
  people,
  size,
  max = 3,
  surface,
  className,
}: {
  readonly pubkeys: ReadonlyArray<string>;
  readonly people: ReadonlyArray<TeamRelayChatPerson>;
  readonly size: TeamRelayAvatarSize;
  readonly max?: number;
  readonly surface?: "background" | "sidebar" | "elevated" | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <span aria-hidden className={cn("inline-flex shrink-0 items-center -space-x-0.5", className)}>
      {distinctPeople(pubkeys, people)
        .slice(0, max)
        .map((key) => (
          <TeamRelayAvatar
            key={key}
            pubkey={key}
            people={people}
            size={size}
            surface={surface}
            ring
          />
        ))}
    </span>
  );
}

/** Footprint, face size, and the front face's corner radius, in px. */
const GROUP_GEOMETRY = {
  20: { footprint: "size-5", face: 14, side: 20, radius: 2 },
  24: { footprint: "size-6", face: 16, side: 24, radius: 4 },
  72: { footprint: "size-18", face: 48, side: 72, radius: 12 },
} as const;

/**
 * Masks the back face where the front one sits, plus a gap, so the cutout shows whatever is
 * behind (a tinted selected row, a wallpaper) instead of a ring painted in one surface colour.
 */
function cutoutMask(side: number, face: number, radius: number) {
  const gap = side >= 72 ? 3 : side >= 24 ? 2 : 1.5;
  const x = side - face - gap;
  const w = face + gap * 2;
  const r = radius + gap;
  const hole = `M${x + r} ${x}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${w - 2 * r}a${r} ${r} 0 0 1 -${r} ${r}h-${w - 2 * r}a${r} ${r} 0 0 1 -${r} -${r}v-${w - 2 * r}a${r} ${r} 0 0 1 ${r} -${r}z`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${face} ${face}"><path fill-rule="evenodd" d="M0 0h${face}v${face}H0z${hole}"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/**
 * A group DM's one picture, everywhere it appears: two faces overlapping on the diagonal inside
 * the footprint of a single avatar, the back one cut out around the front one. `overflow`
 * adds "+N" for the people not shown, for the conversation header.
 */
export function TeamRelayGroupAvatar({
  pubkeys,
  people,
  size,
  overflow = false,
  className,
}: {
  /** Everyone else in the group, without the reader. */
  readonly pubkeys: ReadonlyArray<string>;
  readonly people: ReadonlyArray<TeamRelayChatPerson>;
  readonly size: 20 | 24 | 72;
  readonly overflow?: boolean;
  readonly className?: string | undefined;
}) {
  const keys = distinctPeople(pubkeys, people);
  const [back, front] = keys;
  const { footprint, face, side, radius } = GROUP_GEOMETRY[size];
  const mask = cutoutMask(side, face, radius);
  const hidden = keys.length - 2;
  return (
    <span
      data-dm-avatar="group"
      aria-hidden
      className={cn("inline-flex shrink-0 items-center gap-1", className)}
    >
      <span className={cn("relative shrink-0", footprint)}>
        {back ? (
          <span
            className="absolute top-0 left-0 flex"
            style={front ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
          >
            <TeamRelayAvatar pubkey={back} people={people} size={face} />
          </span>
        ) : null}
        {front ? (
          <TeamRelayAvatar
            pubkey={front}
            people={people}
            size={face}
            className="absolute right-0 bottom-0"
          />
        ) : null}
      </span>
      {overflow && hidden > 0 ? (
        <span className="font-medium text-messaging-muted text-xs tabular-nums">+{hidden}</span>
      ) : null}
    </span>
  );
}
