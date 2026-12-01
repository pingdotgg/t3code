import type { ServerProvider } from "@t3tools/contracts";

import type { ComposerTrigger } from "../composer-logic";

export function detectCommandArgumentTrigger(text: string, cursor: number): ComposerTrigger | null {
  const lineStart = text.lastIndexOf("\n", cursor - 1) + 1;
  const match = /^\/([\w:.-]+)[ \t]+([\w-]*)$/.exec(text.slice(lineStart, cursor));
  if (!match) return null;
  const query = match[2] ?? "";
  return {
    kind: "slash-argument",
    command: match[1]!,
    query,
    rangeStart: cursor - query.length,
    rangeEnd: cursor,
  };
}

export function commandArgumentChoices(
  command: ServerProvider["slashCommands"][number] | undefined,
  query: string,
) {
  const hint = command?.input?.hint;
  const group = hint?.match(/\[((?:[^[\]]|\[[^\]]*\])*)\]|<([^<>]*)>/);
  const alternatives = (group?.[1] ?? group?.[2] ?? "").split("|");
  const values = [
    ...new Set(
      alternatives
        .map((value) => value.trim().split(/\s+/)[0] ?? "")
        .filter((value) => /^-{0,2}[A-Za-z][\w-]*$/.test(value)),
    ),
  ];
  return values.length < 2
    ? []
    : values.filter((value) => value.toLowerCase().startsWith(query.toLowerCase()));
}
