import { KIN_SELLS_MAX, kinCharacterSeat } from "@t3tools/contracts";

/** Setting Kin up for the kind of company it is: the question a new company is asked, and the way back in. */
export const KIN_SET_UP = {
  question: "What does your company sell, and to whom?",
  example:
    "For example: a mobile puzzle game, paid in-app and by subscription, for casual players.",
  hint: "Optional. Avalon Flow uses it to suggest a set-up that fits.",
  max: KIN_SELLS_MAX,
  /** Settings › Sections, owner level only. */
  title: "Your kind of company",
  detail:
    "Your Chief of staff suggests sections and lists that fit what you sell. Nothing changes until you confirm each one.",
  action: "Set up for my kind of company…",
  noChief: "This needs a Chief of staff. Add one under Agents.",
  failed: "Couldn't open the chat with your Chief of staff.",
  /** The message the action sends as the owner's own. */
  ask: "Set Avalon Flow up for my kind of company. Go by What we sell, and ask me what we sell if it doesn't say.",
} as const;

/** A lead in the Chief of staff's seat, by the same reading of its area as the host's. */
export const kinIsChiefOfStaff = (domain: string) => kinCharacterSeat(domain) === "chief-of-staff";

/** The live Chief of staff the action asks, by id so every client picks the same one. */
export const kinSetUpChief = <
  Lead extends { readonly agentId: string; readonly domain: string; readonly retired?: unknown },
>(
  leads: ReadonlyArray<Lead>,
): Lead | null =>
  [...leads]
    .filter((lead) => kinIsChiefOfStaff(lead.domain) && lead.retired === undefined)
    .sort((a, b) => (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0))[0] ?? null;

/**
 * The answer a new company gave, as the host wrote it: the line between What we sell's title and
 * its first section. Null for Kin's bare outline or a doc written another way.
 */
export function kinWhatWeSellAnswer(body: string): string | null {
  const lines = body.split("\n");
  const title = lines.findIndex((line) => /^#\s/.test(line));
  if (title === -1) return null;
  const rest = lines.slice(title + 1);
  const next = rest.findIndex((line) => /^#{1,6}\s/.test(line));
  const answer = (next === -1 ? rest : rest.slice(0, next)).join(" ").replace(/\s+/g, " ").trim();
  return answer === "" ? null : answer;
}

/** The intro's line in the Chief of staff's first chat when the company said what it sells. */
export const kinIntroSetUpLine = (agentName: string, answer: string) =>
  `You said you sell: ${answer.replace(/[.!?\s]+$/, "")}. Say hello and ${agentName} will suggest how to set Avalon Flow up for that.`;
