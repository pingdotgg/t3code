import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { resolveStorage } from "./lib/storage";

export { derivePhysicalProjectKey as projectColorKey } from "@t3tools/client-runtime/state/project-grouping";

// Nightly accepts only named colors. A different icon from another client supersedes the local shade.
type Shade = { readonly base: string; readonly hex: string };
type Shades = Readonly<Record<string, Shade>>;
export const useIconColors = create<{ shades: Shades }>()(
  persist(() => ({ shades: {} }), {
    name: "t3code:icon-colors:v1",
    storage: createJSONStorage(() => resolveStorage(window.localStorage)),
  }),
);

function base(icon: ProjectIconOverride | null | undefined) {
  if (!icon || icon.kind === "emoji") return null;
  return JSON.stringify([icon.kind, icon.kind === "lucide" ? icon.name : icon.text, icon.color]);
}

export function iconShade(
  shades: Shades,
  key: string,
  icon: ProjectIconOverride | null | undefined,
) {
  const saved = shades[key];
  return saved && saved.base === base(icon) && /^#[\da-f]{6}$/i.test(saved.hex)
    ? (saved.hex as `#${string}`)
    : undefined;
}

export function saveIconShade(
  keys: readonly string[],
  icon: ProjectIconOverride | null | undefined,
  hex?: string,
) {
  const signature = base(icon);
  const shades = { ...useIconColors.getState().shades };
  for (const key of keys) {
    if (signature && hex) shades[key] = { base: signature, hex };
    else delete shades[key];
  }
  useIconColors.setState({ shades });
}
