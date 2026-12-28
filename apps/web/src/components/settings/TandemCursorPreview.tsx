import type { TandemCursorStyle } from "@t3tools/contracts/desktopControl";
import type { TandemCursorPalette } from "@t3tools/client-runtime/tandem-cursor-palette";
import { useId } from "react";

// Still pictures of the cursor the macOS helper draws (native/desktop-control/CursorSprites.swift
// and NamedPointerSprite.swift), at rest. `light` is the variant for light backdrops, which the
// helper picks when the Mac is in light mode.

const INK = "#0f172a";
const WHITE = "#ffffff";
const NIGHT = "#1e1b4b";
/** The helper draws its tag in English too; it names the product. */
const TAG = "Tandem";

function Orb({ id, light, p }: { id: string; light: boolean; p: TandemCursorPalette }) {
  return (
    <svg width="40" height="40" viewBox="-20 -20 40 40" aria-hidden>
      <defs>
        <radialGradient id={`${id}h`} cx=".5" cy=".5" r=".5">
          <stop offset="0%" stopColor={p.hi} stopOpacity={light ? 0.34 : 0.44} />
          <stop offset="60%" stopColor={p.main} stopOpacity={light ? 0.12 : 0.16} />
          <stop offset="100%" stopColor={p.main} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}b`} cx=".34" cy=".28" r=".78">
          <stop offset="0%" stopColor={WHITE} />
          <stop offset="26%" stopColor={p.pale} />
          <stop offset="58%" stopColor={p.main} />
          <stop offset="86%" stopColor={p.deep} />
          <stop offset="100%" stopColor={p.bounce} />
        </radialGradient>
        <filter id={`${id}s`} x="-40%" y="-40%" width="180%" height="180%">
          <feDropShadow
            dx="0"
            dy="2"
            stdDeviation="2.2"
            floodColor={INK}
            floodOpacity={light ? 0.34 : 0.5}
          />
        </filter>
      </defs>
      <circle r="19" fill={`url(#${id}h)`} />
      <g filter={`url(#${id}s)`}>
        <circle r="11" fill={`url(#${id}b)`} />
        <circle
          r="11.3"
          fill="none"
          stroke={light ? p.rimDark : NIGHT}
          strokeOpacity={light ? 0.52 : 0.45}
          strokeWidth="1.2"
        />
        <circle r="10.2" fill="none" stroke={WHITE} strokeOpacity=".6" strokeWidth="1.1" />
        <ellipse
          cx="-3.6"
          cy="-4.3"
          rx="4.2"
          ry="2.3"
          transform="rotate(-32 -3.6 -4.3)"
          fill={WHITE}
          opacity=".76"
        />
        <ellipse
          cx="4.2"
          cy="5"
          rx="3.2"
          ry="1.5"
          transform="rotate(-32 4.2 5)"
          fill={p.pale}
          opacity=".48"
        />
        <circle
          r="2.3"
          fill={WHITE}
          stroke={light ? p.rimDark : p.main}
          strokeOpacity={light ? 0.55 : 0.28}
          strokeWidth=".75"
        />
      </g>
    </svg>
  );
}

function Named({ id, light, p }: { id: string; light: boolean; p: TandemCursorPalette }) {
  return (
    <svg width="96" height="42" viewBox="0 0 96 42" aria-hidden>
      <defs>
        <linearGradient id={`${id}a`} x1="0" y1="0" x2=".9" y2="1">
          <stop offset="0%" stopColor={p.hi} />
          <stop offset="52%" stopColor={p.main} />
          <stop offset="100%" stopColor={p.deep} />
        </linearGradient>
        <linearGradient id={`${id}p`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor={p.deep} />
          <stop offset="100%" stopColor={p.rimDark} />
        </linearGradient>
        <linearGradient id={`${id}g`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={WHITE} stopOpacity=".4" />
          <stop offset="100%" stopColor={WHITE} stopOpacity="0" />
        </linearGradient>
        <filter id={`${id}s`} x="-35%" y="-35%" width="175%" height="185%">
          <feDropShadow
            dx="0"
            dy="2"
            stdDeviation="2"
            floodColor={INK}
            floodOpacity={light ? 0.34 : 0.48}
          />
        </filter>
      </defs>
      <g filter={`url(#${id}s)`}>
        <rect x="20" y="20" width="66" height="19" rx="9.5" fill={`url(#${id}p)`} />
        <rect x="20.6" y="20.6" width="64.8" height="9" rx="5" fill={`url(#${id}g)`} />
        <rect
          x="20"
          y="20"
          width="66"
          height="19"
          rx="9.5"
          fill="none"
          stroke={light ? p.rimDark : WHITE}
          strokeOpacity={light ? 0.45 : 0.55}
          strokeWidth="1"
        />
        <circle cx="30" cy="29.5" r="2.5" fill={p.dot} />
        <text
          x="58"
          y="33.1"
          textAnchor="middle"
          fontFamily="-apple-system,BlinkMacSystemFont,sans-serif"
          fontSize="10.5"
          fontWeight="600"
          letterSpacing="-0.01em"
          fill={WHITE}
        >
          {TAG}
        </text>
      </g>
      <g filter={`url(#${id}s)`}>
        <path
          d="M4 4 L22.2 12.2 Q24.4 13.2 22.1 14.3 L15.2 16.9 Q13.9 17.4 13.4 18.7 L10.7 25.6 Q9.7 27.9 8.6 25.6 Z"
          fill={`url(#${id}a)`}
          stroke={WHITE}
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path d="M5.6 5.6 L20.4 12.4 L13.4 15.2 Z" fill={WHITE} opacity=".26" />
      </g>
    </svg>
  );
}

function Ring({ light, p, guard }: { light: boolean; p: TandemCursorPalette; guard: number }) {
  const base = light ? p.rimDark : WHITE;
  return (
    <>
      <circle
        r="13.5"
        fill={p.main}
        fillOpacity=".06"
        stroke={light ? WHITE : INK}
        strokeOpacity={light ? 0.82 : guard}
        strokeWidth="3.2"
      />
      <circle r="13.5" fill="none" stroke={base} strokeOpacity=".92" strokeWidth="1.35" />
      <g stroke={base} strokeWidth="1.3" strokeLinecap="round">
        <line x1="0" y1="-16.5" x2="0" y2="-13.5" />
        <line x1="0" y1="13.5" x2="0" y2="16.5" />
        <line x1="-16.5" y1="0" x2="-13.5" y2="0" />
        <line x1="13.5" y1="0" x2="16.5" y2="0" />
      </g>
    </>
  );
}

function Reticle({ id, light, p }: { id: string; light: boolean; p: TandemCursorPalette }) {
  const tip = light ? p.deep : WHITE;
  return (
    <svg width="40" height="40" viewBox="-20 -20 40 40" aria-hidden>
      <defs>
        <linearGradient id={`${id}a`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor={p.main} stopOpacity=".1" />
          <stop offset="55%" stopColor={p.hi} />
          <stop offset="100%" stopColor={tip} />
        </linearGradient>
      </defs>
      <Ring light={light} p={p} guard={0.72} />
      <path
        d="M0 -13.5 A13.5 13.5 0 0 1 13.1 -3.3"
        fill="none"
        stroke={`url(#${id}a)`}
        strokeWidth="2.7"
        strokeLinecap="round"
      />
      <circle cx="13.1" cy="-3.3" r="1.5" fill={tip} />
      <circle r="3.2" fill={light ? WHITE : p.rimDark} opacity={light ? 0.75 : 0.95} />
      <circle r="2.2" fill={light ? p.deep : WHITE} />
    </svg>
  );
}

function OrbLens({ id, light, p }: { id: string; light: boolean; p: TandemCursorPalette }) {
  return (
    <svg width="40" height="40" viewBox="-20 -20 40 40" aria-hidden>
      <defs>
        <radialGradient id={`${id}h`} cx=".5" cy=".5" r=".5">
          <stop offset="0%" stopColor={p.hi} stopOpacity={light ? 0.3 : 0.42} />
          <stop offset="68%" stopColor={p.main} stopOpacity=".1" />
          <stop offset="100%" stopColor={p.main} stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}b`} cx=".34" cy=".28" r=".78">
          <stop offset="0%" stopColor={WHITE} />
          <stop offset="28%" stopColor={p.pale} />
          <stop offset="62%" stopColor={p.main} />
          <stop offset="92%" stopColor={p.deep} />
          <stop offset="100%" stopColor={p.bounce} />
        </radialGradient>
      </defs>
      <circle r="18.5" fill={`url(#${id}h)`} />
      <circle r="10" fill={`url(#${id}b)`} />
      <circle
        r="10.2"
        fill="none"
        stroke={light ? p.rimDark : WHITE}
        strokeOpacity={light ? 0.48 : 0.72}
        strokeWidth="1.15"
      />
      <ellipse
        cx="-3.3"
        cy="-3.9"
        rx="3.7"
        ry="2"
        transform="rotate(-32 -3.3 -3.9)"
        fill={WHITE}
        opacity=".76"
      />
      <g opacity=".28" transform="scale(1.12)">
        <Ring light={light} p={p} guard={0.72} />
      </g>
      <circle r="2.2" fill={WHITE} stroke={light ? p.rimDark : p.deep} strokeWidth=".9" />
    </svg>
  );
}

const PICTURES = { named: Named, orb: Orb, reticle: Reticle, hybrid: OrbLens } as const;

/** The style in both variants; the app's own light or dark mode shows the matching one. */
export function TandemCursorPreview({
  style,
  palette,
}: {
  style: TandemCursorStyle;
  palette: TandemCursorPalette;
}) {
  const id = useId().replaceAll(":", "");
  const Picture = PICTURES[style];
  return (
    <>
      <span className="contents dark:hidden">
        <Picture id={`${id}l`} light p={palette} />
      </span>
      <span className="hidden dark:contents">
        <Picture id={`${id}d`} light={false} p={palette} />
      </span>
    </>
  );
}
