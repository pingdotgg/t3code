import type { ProviderOptionChoice, ProviderOptionDescriptor } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";

/** The one cross-provider vocabulary shown for an agent's session mode. */
export const MODE_TAXONOMY_LABELS = ["Plan", "Edit", "Autonomous", "Guarded"] as const;
export type ModeTaxonomyLabel = (typeof MODE_TAXONOMY_LABELS)[number];

function normalizationToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-");
}

/**
 * Raw mode ids (and their human labels) from Codex, Devin/ZCode, GLM and ACP agents.
 * Only the shown text is normalized; the option's `id` is still what gets written.
 */
const MODE_TOKENS: Readonly<Record<string, ModeTaxonomyLabel>> = {
  plan: "Plan",
  planning: "Plan",
  build: "Edit",
  edit: "Edit",
  edits: "Edit",
  code: "Edit",
  coding: "Edit",
  default: "Edit",
  normal: "Edit",
  smart: "Edit",
  "accept-edits": "Edit",
  write: "Edit",
  yolo: "Autonomous",
  bypass: "Autonomous",
  "bypass-permissions": "Autonomous",
  autonomous: "Autonomous",
  auto: "Autonomous",
  "full-access": "Autonomous",
  unrestricted: "Autonomous",
  guarded: "Guarded",
  guard: "Guarded",
  ask: "Guarded",
  "approval-required": "Guarded",
  supervised: "Guarded",
  review: "Guarded",
};

const MODE_DESCRIPTOR_TOKENS: ReadonlySet<string> = new Set([
  "agent",
  "agent-mode",
  "agentmode",
  "mode",
  "session-mode",
  "sessionmode",
  "approval-mode",
  "approvalmode",
  "permission-mode",
  "permissionmode",
]);

type ModeChoice = Pick<ProviderOptionChoice, "id" | "label">;

export function resolveModeTaxonomy(choice: ModeChoice): ModeTaxonomyLabel | null {
  return (
    MODE_TOKENS[normalizationToken(choice.id)] ??
    MODE_TOKENS[normalizationToken(choice.label)] ??
    null
  );
}

export function isModeTraitDescriptor(descriptor: ProviderOptionDescriptor): boolean {
  if (descriptor.role === "mode") return true;
  if (MODE_DESCRIPTOR_TOKENS.has(normalizationToken(descriptor.id))) return true;
  return (
    descriptor.type === "select" &&
    descriptor.options.length > 0 &&
    descriptor.options.every((option) => resolveModeTaxonomy(option) !== null)
  );
}

export function presentOptionLabel(
  choice: ModeChoice,
  descriptor: ProviderOptionDescriptor,
): string {
  return (isModeTraitDescriptor(descriptor) ? resolveModeTaxonomy(choice) : null) ?? choice.label;
}

export function presentCurrentValueLabel(
  descriptor: ProviderOptionDescriptor,
  rawLabel: string | null | undefined,
): string {
  if (!rawLabel || descriptor.type !== "select" || !isModeTraitDescriptor(descriptor)) {
    return rawLabel ?? "";
  }
  const matched = descriptor.options.find(
    (option) =>
      normalizationToken(option.id) === normalizationToken(rawLabel) ||
      normalizationToken(option.label) === normalizationToken(rawLabel),
  );
  return matched
    ? presentOptionLabel(matched, descriptor)
    : (MODE_TOKENS[normalizationToken(rawLabel)] ?? rawLabel);
}

const MODE_CONTROL_LABEL = msg({ context: "label for the agent session mode control" })`Mode`;

export function presentDescriptorLabel(descriptor: ProviderOptionDescriptor): string {
  return isModeTraitDescriptor(descriptor) ? m(MODE_CONTROL_LABEL) : descriptor.label;
}
