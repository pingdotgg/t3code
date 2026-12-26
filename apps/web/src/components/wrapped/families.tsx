import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import type { WrappedReport } from "@t3tools/shared/wrappedReport";
import type { CSSProperties } from "react";

import { CLAUDE_LOGO_PATH, OPENAI_LOGO_PATH } from "../logoPaths";
import type { Mark } from "./scene";

interface Family {
  readonly name: string;
  readonly logo: Mark | null;
  /** Its colour on a dark slide and on a light one. */
  readonly dark: string;
  readonly light: string;
}

function provider(driver: string, dark: string, light: string): Family {
  const { label, icon } = getProviderClient(driver)!;
  const [x, y, w, h] = icon!.viewBox.split(" ").map(Number);
  return {
    name: label,
    // Parts with a fill of their own are details that only a logo in full colour needs.
    logo: { x: x!, y: y!, w: w!, h: h!, paths: icon!.paths.filter(({ fill }) => !fill) },
    dark,
    light,
  };
}

const FAMILY: Record<WrappedFamily, Family> = {
  claude: {
    name: "Claude",
    logo: { x: 0, y: 0, w: 256, h: 257, paths: [{ d: CLAUDE_LOGO_PATH }] },
    dark: "#F08A5D",
    light: "#D2582B",
  },
  codex: {
    name: "Codex",
    logo: {
      x: 100,
      y: 100,
      w: 411,
      h: 411,
      paths: [{ d: OPENAI_LOGO_PATH, fillRule: "evenodd" }],
    },
    dark: "#F4EFE6",
    light: "#10142A",
  },
  gemini: {
    name: "Gemini",
    logo: {
      x: 0,
      y: 0,
      w: 24,
      h: 24,
      paths: [
        {
          d: "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81",
        },
      ],
    },
    dark: "#6EA0FF",
    light: "#2F5BFF",
  },
  cursor: provider("cursor", "#5CD6C0", "#0F766E"),
  opencode: provider("opencode", "#F2C14E", "#8A5A00"),
  kiro: provider("kiro", "#B48CFF", "#7C3AED"),
  muse: provider("muse", "#FF8DB8", "#BE185D"),
  pi: provider("pi", "#A5D86E", "#4D7C0F"),
  fx: provider("fx", "#7DD3FC", "#0369A1"),
  other: { name: "", logo: null, dark: "#8A90A0", light: "#8A90A0" },
};

export const FAMILIES = Object.keys(FAMILY) as ReadonlyArray<WrappedFamily>;

type Families = NonNullable<WrappedReport["families"]>;
type Shares = NonNullable<Families[number]["shares"]>;

export const familyName = (family: WrappedFamily) => FAMILY[family].name;
export const familyLogo = (family: WrappedFamily) => FAMILY[family].logo;
export const familyColor = (family: WrappedFamily, dark: boolean) =>
  FAMILY[family][dark ? "dark" : "light"];

/** The families a chart shows enough of to need a name. */
export const shownFamilies = (families: Families) =>
  FAMILIES.filter((family) => families.some(({ shares }) => (shares?.[family] ?? 0) >= 0.01));

export const leadingFamily = (shares: Shares) =>
  FAMILIES.reduce((a, b) => ((shares[b] ?? 0) > (shares[a] ?? 0) ? b : a));

/** A family's logo in the colour and size of the text around it. */
export function Logo({
  family,
  style,
}: {
  readonly family: WrappedFamily;
  readonly style?: CSSProperties;
}) {
  const logo = familyLogo(family);
  if (!logo) return null;
  return (
    <svg
      viewBox={`${logo.x} ${logo.y} ${logo.w} ${logo.h}`}
      aria-hidden="true"
      fill="currentColor"
      style={{ width: "1em", height: "1em", flex: "none", ...style }}
    >
      {logo.paths.map(({ d, fillRule }) => (
        <path key={d} d={d} fillRule={fillRule} />
      ))}
    </svg>
  );
}
