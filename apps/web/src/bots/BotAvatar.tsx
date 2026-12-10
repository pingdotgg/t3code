import type { BotAvatar as Avatar, AvatarColor, AvatarEyes, AvatarShape } from "@t3tools/contracts";

const eyeInk = "#28222f";

const fills: Record<AvatarColor, string> = {
  orange: "#e58454",
  amber: "#e4ac54",
  blue: "#75a6e8",
  violet: "#ad91de",
  pink: "#d987aa",
  teal: "#66b8aa",
  green: "#95b962",
  brown: "#ac8b71",
  ink: "#8791a8",
  gray: "#a1a4ad",
};

const silhouettes: Record<AvatarShape, string> = {
  blob: "M4 13C4 6 9 3 13 4c5 0 8 4 8 9 0 5-4 8-9 8s-8-3-8-8Z",
  pill: "M9 5h6a7 7 0 1 1 0 14H9A7 7 0 0 1 9 5Z",
  drop: "M12 3c3 4 8 8 8 12a8 8 0 1 1-16 0c0-4 5-8 8-12Z",
  pebble: "M4 9c2-4 8-6 12-4s6 7 4 11-7 5-11 4-7-6-5-11Z",
  flower: "M8 6c1-5 7-5 8 0 5-2 8 3 4 6 4 4 0 9-4 6-1 5-7 5-8 0-4 3-8-2-4-6-4-3-1-8 4-6Z",
  cloud: "M5 10c0-4 5-6 8-3 3-2 7-1 7 3 4 2 2 8-2 8H6c-6 0-6-7-1-8Z",
  ghost: "M4 12a8 8 0 0 1 16 0v8l-4-2-4 2-4-2-4 2Z",
  cat: "M4 5l5 3h6l5-3v9c0 4-4 6-8 6s-8-2-8-6Z",
  hex: "M8 4h8l5 8-5 8H8l-5-8Z",
  circle: "M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Z",
  bean: "M4 13c0-5 3-9 8-9 5 0 8 3 8 6 0 4-4 3-5 7-2 6-11 4-11-4Z",
  tri: "M11 4a1 1 0 0 1 2 0l8 13a2 2 0 0 1-2 3H5a2 2 0 0 1-2-3Z",
};

const eyes: Record<AvatarEyes, string> = {
  marks: "M9 11v3m6-3v3",
  dot: "M9 13h.1m6 0h.1",
  oval: "M9 11.5v2m6-2v2",
  pixel: "M9 12v2m6-2v2",
  sleepy: "M8 13l2 1m4 0 2-1",
};

export function BotAvatar({ avatar }: { avatar: Avatar }) {
  return (
    <svg aria-hidden="true" className="size-6 shrink-0" viewBox="0 0 24 24">
      <path d={silhouettes[avatar.shape]} fill={fills[avatar.color]} />
      <path
        d={eyes[avatar.eyes]}
        fill="none"
        stroke={eyeInk}
        strokeLinecap="round"
        strokeWidth="1.7"
      />
    </svg>
  );
}
