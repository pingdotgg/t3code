import type {
  BotAvatar as BotAvatarValue,
  BotAvatarColor,
  BotAvatarShape,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

const OBSIDIAN = "#141418";
const IVORY = "#F4F1EA";

// Matte tones that read on dark chrome; dark covers get ivory eyes so the face stays legible.
export const BOT_AVATAR_COLOR_HEX: Readonly<Record<BotAvatarColor, string>> = {
  gray: "#A1A1AA",
  red: "#F28B82",
  orange: "#F6A86B",
  amber: "#F5C451",
  yellow: "#EEDC6A",
  lime: "#B5DC6A",
  green: "#7BD192",
  emerald: "#5FCFA4",
  teal: "#5CC8BE",
  cyan: "#6CCCE0",
  sky: "#7DBEF0",
  blue: "#8AA8F5",
  indigo: "#9B9CF2",
  violet: "#B29AF0",
  purple: "#C79BEB",
  fuchsia: "#E49CE6",
  pink: "#F09CC6",
  rose: "#F2959F",
  white: IVORY,
  black: "#2B2B33",
};

const DARK_COVERS: ReadonlySet<BotAvatarColor> = new Set(["black"]);

const SIZE_CLASSES = {
  xs: "size-5",
  sm: "size-6",
  md: "size-8",
  lg: "size-12",
  xl: "size-24",
} as const;

type BotAvatarSize = keyof typeof SIZE_CLASSES;

interface FaceGeometry {
  readonly body: (fill: string) => ReactNode;
  /** Eye centres; each pill tilts a little differently so the face looks curious, not stamped. */
  readonly eyes: readonly [readonly [number, number], readonly [number, number]];
}

const roundedPolygon = (points: string) => (fill: string) => (
  <polygon points={points} fill={fill} stroke={fill} strokeWidth={10} strokeLinejoin="round" />
);

const FACES: Readonly<Record<BotAvatarShape, FaceGeometry>> = {
  circle: {
    body: (fill) => (
      <path
        d="M33 6C48 6 58 17 58 33C58 49 46 58 31 58C16 58 6 48 6 32C6 16 18 6 33 6Z"
        fill={fill}
      />
    ),
    eyes: [
      [25, 30],
      [39, 29],
    ],
  },
  squircle: {
    body: (fill) => (
      <g fill={fill}>
        <circle cx={17} cy={15} r={8} />
        <circle cx={47} cy={15} r={8} />
        <rect x={6} y={13} width={52} height={45} rx={19} />
      </g>
    ),
    eyes: [
      [25, 35],
      [39, 35],
    ],
  },
  square: {
    body: (fill) => <rect x={7} y={7} width={50} height={50} rx={14} fill={fill} />,
    eyes: [
      [25, 31],
      [39, 31],
    ],
  },
  hexagon: {
    body: roundedPolygon("23,10 41,10 54,23 54,41 41,54 23,54 10,41 10,23"),
    eyes: [
      [25, 31],
      [39, 31],
    ],
  },
  diamond: {
    body: roundedPolygon("32,9 55,32 32,55 9,32"),
    eyes: [
      [26, 32],
      [38, 32],
    ],
  },
  bell: {
    body: (fill) => (
      <path
        d="M32 6C45 6 53 16 53 29V42C53 45 55 47 57 49C59 51 58 56 54 56H10C6 56 5 51 7 49C9 47 11 45 11 42V29C11 16 19 6 32 6Z"
        fill={fill}
      />
    ),
    eyes: [
      [25, 32],
      [39, 32],
    ],
  },
};

const EYE_TILT = [-9, -4] as const;

export function BotAvatar({
  avatar,
  name,
  size = "md",
  primary = false,
  className,
}: {
  readonly avatar: BotAvatarValue;
  /** Labels the face for assistive tech; omit when a visible name sits beside it. */
  readonly name?: string;
  readonly size?: BotAvatarSize;
  readonly primary?: boolean;
  readonly className?: string;
}) {
  const gt = useGT();
  const face = FACES[avatar.shape];
  const body = BOT_AVATAR_COLOR_HEX[avatar.coverColor];
  const eye = DARK_COVERS.has(avatar.coverColor) ? IVORY : OBSIDIAN;
  const label =
    name === undefined ? undefined : primary ? gt("{name}, primary bot", { name }) : name;
  return (
    <svg
      viewBox="0 0 64 64"
      data-slot="bot-avatar"
      data-shape={avatar.shape}
      data-color={avatar.coverColor}
      role={label === undefined ? undefined : "img"}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      className={cn("shrink-0 overflow-visible", SIZE_CLASSES[size], className)}
    >
      {face.body(body)}
      {face.eyes.map(([cx, cy], index) => (
        <rect
          key={index === 0 ? "left" : "right"}
          x={cx - 2.75}
          y={cy - 6}
          width={5.5}
          height={12}
          rx={2.75}
          fill={eye}
          transform={`rotate(${EYE_TILT[index]} ${cx} ${cy})`}
        />
      ))}
      {primary ? (
        <g data-slot="bot-avatar-primary">
          <circle cx={54} cy={10} r={9} fill={OBSIDIAN} />
          <path
            d="M54 4.6L55.6 8.1L59.4 8.5L56.6 11.1L57.4 14.9L54 13L50.6 14.9L51.4 11.1L48.6 8.5L52.4 8.1Z"
            fill="currentColor"
            className="text-warning"
          />
        </g>
      ) : null}
    </svg>
  );
}
