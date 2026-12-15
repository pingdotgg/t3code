/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { wholeWorkRow } from "@t3tools/client-runtime/moorage-work";
import type { WorkRow } from "@t3tools/client-runtime/moorage-sample-work";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "../state/atom-registry";
import { workEnvironment, workHomeAtom } from "./products";

// Keyed by text, so one item on one server is one atom.
const wholeAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const [environmentId, number] = key.split("\n") as [EnvironmentId | "", string];
    if (environmentId === "") return null;
    const list = get(workEnvironment.list({ environmentId, input: {} }));
    const read = get(workEnvironment.item({ environmentId, input: { number: Number(number) } }));
    const summaries = Option.getOrNull(AsyncResult.value(list))?.items;
    const whole = Option.getOrNull(AsyncResult.value(read));
    // The time is read here, not while drawing, so the same answer gives the same row.
    return summaries === undefined || whole === null
      ? null
      : wholeWorkRow(whole, summaries, Date.now());
  }),
);

/** The item whole, as the server has it now; the list's row until it was read once. */
export function useWholeRow(row: WorkRow | undefined): {
  readonly row: WorkRow | undefined;
  readonly loading: boolean;
} {
  const home = useAtomValue(workHomeAtom);
  const read = useAtomValue(wholeAtom(`${home ?? ""}\n${row?.number ?? 0}`));
  if (row === undefined || read === null) return { row, loading: home !== null };
  return { row: read, loading: false };
}

/** Whether this phone may change Work: a guest link may only look. */
export function useMayChangeWork(): boolean {
  const home = useAtomValue(workHomeAtom);
  return useAtomValue(workEnvironment.update.permissionAtom(home));
}

/** Null when it was kept; otherwise what to tell the person. */
async function send<W, A, E>(
  command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: W }, A, E>,
  input: W,
): Promise<string | null> {
  const home = appAtomRegistry.get(workHomeAtom);
  if (home === null) return "Still connecting to the server that keeps Work.";
  const result = await runAtomCommand(
    appAtomRegistry,
    command,
    { environmentId: home, input },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") return null;
  const error = squashAtomCommandFailure(result);
  return (error instanceof Error && error.message) || "It was not kept. Try again in a moment.";
}

export const decideItem = (row: WorkRow, decision: "accept" | "reject", words: string) =>
  send(workEnvironment.decide, {
    number: row.number,
    expectedRevision: row.revision ?? 1,
    decision,
    ...(words.trim() === "" ? {} : { words: words.trim() }),
  });

export const markItemDone = (row: WorkRow) =>
  send(workEnvironment.markDone, { number: row.number, expectedRevision: row.revision ?? 1 });

export const addItemNote = (row: WorkRow, text: string) =>
  send(workEnvironment.addNote, { number: row.number, text: text.trim() });
