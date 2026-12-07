export const KANBAN_CARD_KINDS = ["bug", "feature", "review"] as const;
export type KanbanCardKind = (typeof KANBAN_CARD_KINDS)[number];

export const isKanbanCardKind = (value: unknown): value is KanbanCardKind =>
  KANBAN_CARD_KINDS.some((kind) => kind === value);

/** What the agent is told before the card's own text when a thread starts from a card of this kind. */
export const KANBAN_CARD_KIND_PROMPTS: Record<KanbanCardKind, string> = {
  bug: "This card is a bug report. Reproduce the bug first, find its root cause, fix it with the smallest change that holds, then verify the fix. Say what caused it.",
  feature:
    "This card is a feature request. Read the code it touches, build it to the acceptance criteria and no further, then verify it works as a user would use it.",
  review:
    "This card asks for a code review. Read the merge request's whole diff, then list concrete problems ranked by severity, each with its file and line. Change no code unless asked.",
};
