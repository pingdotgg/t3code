import { mSource as m, msg } from "gt-react";
import { SpaceBlockId, type SpaceBlock } from "@t2code/contracts/spaces";
import type { MessageResolver } from "~/i18n/messages";
import { randomUUID } from "../lib/utils";

type StarterLine =
  | { readonly type: "heading"; readonly text: string }
  | { readonly type: "callout"; readonly text: string }
  | { readonly type: "paragraph" | "bulleted_item" | "numbered_item" | "todo_item" };

interface StarterTemplate {
  readonly id: string;
  readonly title: string;
  readonly lines: readonly StarterLine[];
}

const heading = (text: string): StarterLine => ({ type: "heading", text });
const paragraph: StarterLine = { type: "paragraph" };
const bullet: StarterLine = { type: "bulleted_item" };
const numbered: StarterLine = { type: "numbered_item" };
const todo: StarterLine = { type: "todo_item" };

export const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  {
    id: "meeting-notes",
    title: msg("Meeting notes"),
    lines: [
      heading(msg("Attendees")),
      bullet,
      heading(msg("Agenda")),
      numbered,
      heading(msg("Notes")),
      paragraph,
      heading(msg("Action items")),
      todo,
    ],
  },
  {
    id: "project-brief",
    title: msg("Project brief"),
    lines: [
      heading(msg("Goal")),
      paragraph,
      heading(msg("Background")),
      paragraph,
      heading(msg("Scope")),
      bullet,
      heading(msg("Milestones")),
      bullet,
      heading(msg("Risks")),
      bullet,
    ],
  },
  {
    id: "decision-log",
    title: msg("Decision log"),
    lines: [
      {
        type: "callout",
        text: msg("Record one decision per page so the reasoning stays findable."),
      },
      heading(msg("Context")),
      paragraph,
      heading(msg("Options")),
      bullet,
      heading(msg("Decision")),
      paragraph,
      heading(msg("Consequences")),
      paragraph,
    ],
  },
  {
    id: "runbook",
    title: msg("Runbook"),
    lines: [
      heading(msg("Purpose")),
      paragraph,
      heading(msg("Prerequisites")),
      bullet,
      heading(msg("Steps")),
      numbered,
      heading(msg("Rollback")),
      paragraph,
      heading(msg("Contacts")),
      bullet,
    ],
  },
];

/** Evenly spaced ranks inside the 128-bit space the editor allocates from. */
const rank = (index: number) => (BigInt(index + 1) << 100n).toString(16).padStart(32, "0");

const run = (text: string) => [{ text, marks: [] }];

/** Fresh block ids on every call: the server requires them unique across the environment. */
export function buildStarterBlocks(
  starter: StarterTemplate,
  resolve: MessageResolver = m,
): SpaceBlock[] {
  return starter.lines.map((line, index) => {
    const base = {
      id: SpaceBlockId.make(randomUUID()),
      parentId: null,
      order: rank(index),
      version: 1 as const,
    };
    switch (line.type) {
      case "heading":
        return { ...base, type: "heading", content: { runs: run(resolve(line.text)), level: 2 } };
      case "callout":
        return {
          ...base,
          type: "callout",
          content: { runs: run(resolve(line.text)), icon: "💡" },
        };
      case "todo_item":
        return { ...base, type: "todo_item", content: { runs: [], checked: false } };
      default:
        return { ...base, type: line.type, content: { runs: [] } };
    }
  });
}
