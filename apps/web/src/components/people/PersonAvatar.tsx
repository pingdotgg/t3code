import { useState } from "react";

import { cn } from "~/lib/utils";

import { personInitials, personToneIndex } from "./personAvatar.logic";

export type PersonAvatarSize = "xs" | "sm" | "md" | "lg";

const SIZES = {
  xs: { box: "size-4 text-3xs", stack: "-space-x-1" },
  sm: { box: "size-5 text-2xs", stack: "-space-x-1" },
  md: { box: "size-6 text-xs", stack: "-space-x-1.5" },
  lg: { box: "size-8 text-sm", stack: "-space-x-1.5" },
} satisfies Record<PersonAvatarSize, { box: string; stack: string }>;

// Theme tones only. Classes are spelled out so Tailwind can see them; order matches the tone index.
const TONES = [
  "bg-primary/15 text-primary",
  "bg-info/15 text-info-foreground",
  "bg-success/15 text-success-foreground",
  "bg-warning/15 text-warning-foreground",
  "bg-destructive/15 text-destructive-foreground",
  "bg-muted-foreground/15 text-muted-foreground",
] as const;

type PhotoOutcome = { readonly url: string; readonly status: "loaded" | "failed" };

/** Decorative: callers show the person's name as text beside it. */
export function PersonAvatar({
  name,
  imageUrl,
  size = "sm",
  className,
}: {
  name: string | null;
  imageUrl?: string | null | undefined;
  size?: PersonAvatarSize;
  className?: string | undefined;
}) {
  const [outcome, setOutcome] = useState<PhotoOutcome | null>(null);
  const url = imageUrl ? imageUrl : null;
  const status = url !== null && outcome?.url === url ? outcome.status : "pending";
  return (
    <span
      aria-hidden
      data-person-avatar
      className={cn(
        "relative flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full font-medium leading-none",
        SIZES[size].box,
        TONES[personToneIndex(name)],
        className,
      )}
    >
      {/* Initials stay until the photo has loaded, so a slow or silent request leaves no blank circle. */}
      {status === "loaded" ? null : personInitials(name)}
      {url !== null && status !== "failed" ? (
        <img
          alt=""
          src={url}
          loading="lazy"
          className={cn(
            "absolute inset-0 size-full object-cover",
            status === "loaded" ? "opacity-100" : "opacity-0",
          )}
          onLoad={() => setOutcome({ url, status: "loaded" })}
          onError={() => setOutcome({ url, status: "failed" })}
        />
      ) : null}
    </span>
  );
}

export function PersonAvatarStack({
  people,
  max = 3,
  size = "sm",
}: {
  people: ReadonlyArray<{
    key: string;
    name: string | null;
    imageUrl?: string | null | undefined;
  }>;
  max?: number;
  size?: PersonAvatarSize;
}) {
  const shown = people.slice(0, Math.max(0, max));
  if (shown.length === 0) return null;
  return (
    <span aria-hidden className={cn("flex items-center", SIZES[size].stack)}>
      {shown.map((person) => (
        <PersonAvatar
          key={person.key}
          name={person.name}
          imageUrl={person.imageUrl}
          size={size}
          className="ring-2 ring-background"
        />
      ))}
    </span>
  );
}
