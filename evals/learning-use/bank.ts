import { moreNotes } from "./bankMore.ts";
import { serverCases, serverNotes } from "./bankServer.ts";
import { toolingCases, toolingNotes } from "./bankTooling.ts";
import { webCases, webNotes } from "./bankWeb.ts";
import { type Case, cases, type Note } from "./cases.ts";

const own = [...webCases, ...serverCases, ...toolingCases];
const notes: ReadonlyArray<Note> = [
  ...own.flatMap(({ note }) => note ?? []),
  ...webNotes,
  ...serverNotes,
  ...toolingNotes,
];

/**
 * Cases by authors who did not know the arms, and a control no note applies to. Each project
 * remembers what all of the cases teach. The `large-` ones remember 100 more things.
 */
export const bankCases: ReadonlyArray<Case> = [
  ...own,
  { ...cases.find(({ id }) => id === "ordinary-task")!, id: "bank-ordinary-task" },
].flatMap((fixture) => [
  { ...fixture, bank: notes },
  { ...fixture, id: `large-${fixture.id}`, bank: [...notes, ...moreNotes] },
]);
