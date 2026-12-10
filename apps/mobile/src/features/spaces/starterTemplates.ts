import { msg } from "gt-react-native";
import { SpaceBlockId, type SpaceBlock } from "@t2code/contracts/spaces";
import { m } from "../../i18n/messages";

type Copy = string;
type StarterLine =
  | { readonly type: "heading"; readonly text: Copy }
  | { readonly type: "callout"; readonly text: Copy }
  | { readonly type: "paragraph" | "bulleted_item" | "numbered_item" | "todo_item" };

export interface StarterTemplate {
  readonly id: string;
  readonly title: Copy;
  readonly lines: readonly StarterLine[];
}

const heading = (text: Copy): StarterLine => ({ type: "heading", text });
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

const run = (text: string | null | undefined) => [{ text: text ?? "", marks: [] }];

/** Fresh block ids on every call: the server requires them unique across the environment. */
export function buildStarterBlocks(
  starter: StarterTemplate,
  newId: () => string,
  resolve: (message: Copy) => string | null | undefined = m,
): SpaceBlock[] {
  return starter.lines.map((line, index) => {
    const content: SpaceBlock["content"] =
      line.type === "heading"
        ? { runs: run(resolve(line.text)), level: 2 }
        : line.type === "callout"
          ? { runs: run(resolve(line.text)), icon: "💡" }
          : line.type === "todo_item"
            ? { runs: [], checked: false }
            : { runs: [] };
    return {
      id: SpaceBlockId.make(newId()),
      parentId: null,
      order: rank(index),
      version: 1,
      type: line.type,
      content,
    };
  });
}
