import type { LanGroupMention, LanGroupWorkStep } from "@t3tools/contracts";

import { mentionKey, type PickedMention } from "./mentions";

/** Words that hand work on from one @ to the next, in the languages the app speaks. */
const CONNECTORS = [
  "做完之后",
  "做完后",
  "完成之后",
  "完成后",
  "然后",
  "接着",
  "之后",
  "after that",
  "afterwards",
  "then",
];
const ENGLISH_CONNECTOR = /^[a-z ]+$/;
const TITLE_MAX = 80;
// Punctuation and spaces that only join a step to the next one.
const EDGE = /^[\s,.;:!?，。；：！？、]+|[\s,.;:!?，。；：！？、]+$/g;

const connectorPattern = (connector: string) =>
  ENGLISH_CONNECTOR.test(connector)
    ? new RegExp(`\\b${connector}\\b`, "i")
    : new RegExp(connector.replace(/\s/g, "\\s*"));

/** A step of the plan as the sender sees it before confirming: who and what. */
export interface WorkPlanStepDraft {
  readonly mention: LanGroupMention;
  /** How the message named it, e.g. "李四's AI". */
  readonly label: string;
  readonly title: string;
  readonly details: string;
}

/** A step's text without the words and punctuation that tie it to its neighbours. */
function stepText(segment: string): string {
  let text = segment.replace(EDGE, "");
  for (let changed = true; changed;) {
    changed = false;
    for (const connector of CONNECTORS) {
      const pattern = connectorPattern(connector);
      const atStart = new RegExp(`^(?:${pattern.source})`, pattern.flags);
      const atEnd = new RegExp(`(?:${pattern.source})$`, pattern.flags);
      const next = text.replace(atStart, "").replace(atEnd, "").replace(EDGE, "");
      if (next !== text) {
        text = next;
        changed = true;
      }
    }
  }
  return text;
}

/**
 * The steps a message hands out, when it @s two or more people or AIs and says one comes after
 * another ("做完后", "then"): each @ starts a step that runs to the next @. Null otherwise, and a
 * single @ is sent as before.
 */
export function proposeWorkPlan(
  text: string,
  live: ReadonlyArray<PickedMention>,
): ReadonlyArray<WorkPlanStepDraft> | null {
  if (new Set(live.map((entry) => mentionKey(entry.mention))).size < 2) return null;
  let withoutMentions = text;
  for (const entry of live.toReversed()) {
    withoutMentions = `${withoutMentions.slice(0, entry.start)} ${withoutMentions.slice(entry.end)}`;
  }
  if (!CONNECTORS.some((connector) => connectorPattern(connector).test(withoutMentions))) {
    return null;
  }
  return live.map((entry, index) => {
    const details = stepText(text.slice(entry.end, live[index + 1]?.start ?? text.length));
    const firstLine = details.split("\n").find((line) => line.trim() !== "") ?? "";
    const title =
      firstLine.length > TITLE_MAX ? `${firstLine.slice(0, TITLE_MAX - 1).trimEnd()}…` : firstLine;
    return { mention: entry.mention, label: entry.label, title: title.trim(), details };
  });
}

/** The confirmed steps as the host takes them; every step needs a title. */
export function workPlanSteps(
  steps: ReadonlyArray<WorkPlanStepDraft>,
): ReadonlyArray<LanGroupWorkStep> | null {
  if (steps.some((step) => step.title.trim() === "")) return null;
  return steps.map((step) => ({
    assignee: step.mention,
    title: step.title.trim(),
    details: step.details.trim(),
  }));
}
