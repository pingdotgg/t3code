import type { DesktopCommand } from "./Commands.ts";

/** The callout id the pill's prompt asks the agent to answer in; its reply streams into it. */
export const ANSWER_CALLOUT = "answer";

const FILLERS =
  /^(?:(?:um+|uh+|er+|hmm+|so|okay|ok|hey|tandem|please|can you|could you)[\s,.!?]+)+/i;
const TITLE_CHARS = 44;

/** A short title for the pill from the request it is working on, so a revision visibly replaces it. */
export const pillTitle = (request: string) => {
  const words = request
    .replace(/\s+/g, " ")
    .trim()
    .replace(FILLERS, "")
    .replace(/[\s.!?,]+$/, "");
  if (words === "") return "";
  const title = words.charAt(0).toUpperCase() + words.slice(1);
  if (title.length <= TITLE_CHARS) return title;
  const cut = title.slice(0, TITLE_CHARS);
  const space = cut.lastIndexOf(" ");
  return `${(space > TITLE_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, "")}…`;
};

const LINE_CHARS = 90;

/** An answer as the pill's single line: its first line, cut at a word with "…" when too long. */
export const pillLine = (answer: string) => {
  const line = (answer.split("\n").find((part) => part.trim() !== "") ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (line.length <= LINE_CHARS) return line;
  const cut = line.slice(0, LINE_CHARS);
  const space = cut.lastIndexOf(" ");
  return `${(space > LINE_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, "")}…`;
};

/** Whether a batch opens the answer callout, clears it, or neither (the last such line wins). */
export const answerCalloutChange = (
  commands: ReadonlyArray<DesktopCommand>,
): "opened" | "cleared" | undefined => {
  let change: "opened" | "cleared" | undefined;
  for (const command of commands) {
    if (command.kind === "ink" && command.ink.shape === "callout") {
      if (command.ink.name === ANSWER_CALLOUT) change = "opened";
    } else if (command.kind === "clear") {
      const all = command.id === undefined && command.name === undefined;
      if (all || command.name === ANSWER_CALLOUT) change = "cleared";
    }
  }
  return change;
};
