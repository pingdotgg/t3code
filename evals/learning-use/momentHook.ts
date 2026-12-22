#!/usr/bin/env node
// A Claude Code hook that runs after every tool call: it gives the agent each note whose path or
// error code the call shows, once. Plain Node, because it starts for every call.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";

import type { MomentNote } from "./memory.ts";

const notesFile = process.argv[2]!;
const { hook_event_name, tool_input, tool_response, error } = JSON.parse(
  NodeFS.readFileSync(0, "utf8"),
);
// What a file holds says little about the task, so of the results only a command's output counts.
const seen = JSON.stringify([tool_input, error, tool_input?.command && tool_response]);
const notes: ReadonlyArray<MomentNote> = JSON.parse(NodeFS.readFileSync(notesFile, "utf8"));
const due = notes.filter(({ anchors }) => anchors.some((anchor) => seen.includes(anchor)));
if (due.length > 0) {
  NodeFS.writeFileSync(notesFile, JSON.stringify(notes.filter((note) => !due.includes(note))));
  const additionalContext = [
    "Notes from the user's earlier threads that mention what you just touched. Check that a note fits before you rely on it.",
    ...due.map(({ line }) => line),
  ].join("\n");
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: hook_event_name, additionalContext } }),
  );
}
