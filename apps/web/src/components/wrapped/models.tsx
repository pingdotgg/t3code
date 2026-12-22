import type { WrappedFamily, WrappedModel } from "@t3tools/contracts";

import { ClaudeAI, GeminiIcon, type Icon, OpenAI } from "../Icons";

export const FAMILY_NAMES = { claude: "Claude", codex: "Codex", gemini: "Gemini" } as const;
export type NamedFamily = keyof typeof FAMILY_NAMES;
export const NAMED_FAMILIES = Object.keys(FAMILY_NAMES) as ReadonlyArray<NamedFamily>;

/** Light enough for dark labels inside a bar, on every card background. */
export const FAMILY_COLORS: Record<WrappedFamily, string> = {
  claude: "#ee9a6e",
  codex: "#f0f2ee",
  gemini: "#82b1ff",
  other: "#b7b3d2",
};

const FAMILY_ICONS: Record<NamedFamily, Icon> = {
  claude: ClaudeAI,
  codex: OpenAI,
  gemini: GeminiIcon,
};

/** The lab's logo in its own color. Nothing for a lab without one here. */
export function FamilyIcon({
  family,
  ...props
}: { readonly family: WrappedFamily } & Omit<Parameters<Icon>[0], "family">) {
  if (family === "other") return null;
  const Logo = FAMILY_ICONS[family];
  return <Logo aria-hidden {...props} style={{ fill: FAMILY_COLORS[family], ...props.style }} />;
}

/** What people call a model: "Astra", "Neon", "Opus". */
function nickname({ name }: WrappedModel): string {
  return (
    /^(?:Opus|Fable|Sonnet|Haiku)\b/u.exec(name)?.[0] ??
    /^(?:GPT-[\d.]+|Gemini [\d.]+) (\p{Lu}\p{Ll}+)$/u.exec(name)?.[1] ??
    name
  );
}

/** Nicknames for two models in one sentence. If both would be the same, they keep full names. */
export function nicknames(
  first: WrappedModel,
  second: WrappedModel,
): readonly [WrappedModel, WrappedModel] {
  if (nickname(first) === nickname(second)) return [first, second];
  return [
    { ...first, name: nickname(first) },
    { ...second, name: nickname(second) },
  ];
}

/** A model or lab in a sentence, with its logo. */
export function ModelName({ name, family }: WrappedModel) {
  return (
    <span className="whitespace-nowrap">
      <FamilyIcon family={family} className="me-[0.2em] -mt-[0.1em] inline-block size-[0.78em]" />
      {name}
    </span>
  );
}
