export type SpecDraft = {
  readonly goal: string;
  readonly audience: string;
  readonly inScope: string;
  readonly outOfScope: string;
  readonly acceptance: string;
  readonly risks: string;
};

export const EMPTY_SPEC_DRAFT: SpecDraft = {
  goal: "",
  audience: "",
  inScope: "",
  outOfScope: "",
  acceptance: "",
  risks: "",
};

export const specDraftStorageKey = (project: string) =>
  `infinitearch:factory:spec-draft:${encodeURIComponent(project)}`;

export function formatSpecDraft(draft: SpecDraft): string {
  return [
    "Goal",
    draft.goal,
    "",
    "Who it's for",
    draft.audience,
    "",
    "In scope",
    draft.inScope,
    "",
    "Out of scope",
    draft.outOfScope,
    "",
    "Acceptance checks",
    draft.acceptance,
    "",
    "Risks",
    draft.risks,
  ].join("\n");
}

export function loadSpecDraft(project: string): SpecDraft {
  if (project === "" || typeof window === "undefined") return EMPTY_SPEC_DRAFT;
  try {
    const value = window.localStorage.getItem(specDraftStorageKey(project));
    if (value === null) return EMPTY_SPEC_DRAFT;
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return EMPTY_SPEC_DRAFT;
    const record = parsed as Record<string, unknown>;
    return {
      goal: typeof record.goal === "string" ? record.goal : "",
      audience: typeof record.audience === "string" ? record.audience : "",
      inScope: typeof record.inScope === "string" ? record.inScope : "",
      outOfScope: typeof record.outOfScope === "string" ? record.outOfScope : "",
      acceptance: typeof record.acceptance === "string" ? record.acceptance : "",
      risks: typeof record.risks === "string" ? record.risks : "",
    };
  } catch {
    return EMPTY_SPEC_DRAFT;
  }
}

export function saveSpecDraft(project: string, draft: SpecDraft): void {
  if (project === "" || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(specDraftStorageKey(project), JSON.stringify(draft));
  } catch {}
}
