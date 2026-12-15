import { useAtomValue } from "@effect/atom-react";
import { wholeWorkRow } from "@t3tools/client-runtime/moorage-work";
import type {
  EnvironmentId,
  MoorageWorkCreateInput,
  MoorageWorkItem,
  MoorageWorkThreadHow,
  MoorageWorkUpdateInput,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { ProductEntry } from "../products/data";
import type { WorkRowView } from "../products/model";
import { send, untilShown, useProductsState, workEnvironment } from "../products/store";
import { tiedTo } from "./threadTies";

// Keyed by text, so one item on one server is one atom.
const wholeAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const [environmentId, number] = key.split("\n") as [EnvironmentId | "", string];
    if (environmentId === "") return null;
    const list = get(workEnvironment.list({ environmentId, input: {} }));
    const read = get(workEnvironment.item({ environmentId, input: { number: Number(number) } }));
    const listed = Option.getOrNull(AsyncResult.value(list));
    const whole = Option.getOrNull(AsyncResult.value(read));
    // The time is read here, not while drawing, so the same answer gives the same row.
    return listed === null || whole === null
      ? null
      : wholeWorkRow(whole, listed.items, Date.now(), listed.threads);
  }),
);

/**
 * The item whole, as the server has it now. Until it was read once, the row from the list stands
 * in, and `loading` says that its text is still on the way.
 */
export function useWholeRow(row: WorkRowView): {
  readonly row: WorkRowView;
  readonly loading: boolean;
} {
  const environmentId = useProductsState().home.server?.id ?? "";
  const read = useAtomValue(wholeAtom(`${environmentId}\n${row.number}`));
  if (read === null) return { row, loading: environmentId !== "" };
  return { row: { ...read, project: row.project }, loading: false };
}

/** Whether this browser may change Work. While its server is away nobody knows, and a change says why it waits. */
export function useMayChangeWork(): boolean {
  const { server, connected } = useProductsState().home;
  const allowed = useAtomValue(workEnvironment.update.permissionAtom(server?.id ?? null));
  return !connected || allowed;
}

/** What a change says when it was not kept; `stale` when somebody changed the item meanwhile. */
export type Kept = { readonly problem: string; readonly stale: boolean } | null;

const itemOf = (products: ReadonlyArray<ProductEntry>, number: number) =>
  products
    .flatMap((product) => product.projects)
    .flatMap((project) => project.items)
    .find((row) => row.number === number);

/** Sends one change, then waits until the list shows it, so no page draws the old item after. */
async function change<W, A, E>(
  command: Parameters<typeof send<W, A, E>>[0],
  input: W,
  shown: (value: A, products: ReadonlyArray<ProductEntry>) => boolean,
): Promise<{ readonly value: A } | { readonly problem: string; readonly stale: boolean }> {
  const sent = await send(command, input);
  if ("problem" in sent) {
    const tag = (sent.error as { readonly _tag?: string } | undefined)?._tag;
    return { problem: sent.problem, stale: tag === "MoorageWorkChangedError" };
  }
  await untilShown((products) => shown(sent.value, products));
  return sent;
}

const showsItem = (item: MoorageWorkItem, products: ReadonlyArray<ProductEntry>) =>
  (itemOf(products, item.number)?.touched ?? 0) > 0 &&
  (itemOf(products, item.number)?.revision ?? 0) >= item.revision;

const kept = (sent: { readonly problem: string; readonly stale: boolean } | object): Kept =>
  "problem" in sent ? sent : null;

export async function createItem(input: MoorageWorkCreateInput) {
  const sent = await change(workEnvironment.create, input, showsItem);
  return "problem" in sent ? sent : { number: sent.value.number };
}

/** `expectedRevision` is the one the change was made from. */
export async function updateItem(
  number: number,
  expectedRevision: number,
  patch: Omit<MoorageWorkUpdateInput, "number" | "expectedRevision">,
): Promise<Kept> {
  return kept(
    await change(workEnvironment.update, { number, expectedRevision, ...patch }, showsItem),
  );
}

/** `workOnIt` records the accept as made by Work on it. */
export async function decide(
  row: WorkRowView,
  decision: "accept" | "reject",
  words: string,
  workOnIt = false,
): Promise<Kept> {
  return kept(
    await change(
      workEnvironment.decide,
      {
        number: row.number,
        expectedRevision: row.revision ?? 1,
        decision,
        ...(words.trim() === "" ? {} : { words: words.trim() }),
        ...(workOnIt ? { way: "work_on_it" as const } : {}),
      },
      showsItem,
    ),
  );
}

export async function markDone(row: WorkRowView): Promise<Kept> {
  return kept(
    await change(
      workEnvironment.markDone,
      { number: row.number, expectedRevision: row.revision ?? 1 },
      showsItem,
    ),
  );
}

export async function addNote(row: WorkRowView, text: string): Promise<Kept> {
  const touched = row.touched ?? 0;
  return kept(
    await change(
      workEnvironment.addNote,
      { number: row.number, text },
      (_note, products) => (itemOf(products, row.number)?.touched ?? 0) > touched,
    ),
  );
}

/** Puts the item into a Milestone, a new one when `title` names it, or takes it out with null. */
export async function setMilestone(
  row: WorkRowView,
  target: { readonly number: number } | { readonly title: string } | null,
): Promise<Kept> {
  let number = target === null ? null : "number" in target ? target.number : null;
  if (target !== null && "title" in target) {
    const made = await change(
      workEnvironment.saveMilestone,
      { project: row.project.slug, title: target.title },
      (milestone, products) =>
        products.some((product) =>
          product.projects.some((project) =>
            project.milestones.some((entry) => entry.key === String(milestone.number)),
          ),
        ),
    );
    if ("problem" in made) return made;
    number = made.value.number;
  }
  const holds = (products: ReadonlyArray<ProductEntry>) =>
    products
      .flatMap((product) => product.projects)
      .flatMap((project) => project.milestones)
      .find((entry) => entry.numbers.includes(row.number))?.key ?? null;
  return kept(
    await change(
      workEnvironment.setMilestone,
      { number: row.number, milestone: number },
      (_milestone, products) => holds(products) === (number === null ? null : String(number)),
    ),
  );
}

const isTied = (products: ReadonlyArray<ProductEntry>, number: number, thread: ScopedThreadRef) =>
  itemOf(products, number)?.threads?.some(tiedTo(thread)) === true;

const idsOf = ({ environmentId, threadId }: ScopedThreadRef) => ({ environmentId, threadId });

export async function tieThread(
  row: WorkRowView,
  thread: ScopedThreadRef,
  how: MoorageWorkThreadHow,
): Promise<Kept> {
  return kept(
    await change(
      workEnvironment.tie,
      { number: row.number, ...idsOf(thread), how },
      (_tie, products) => isTied(products, row.number, thread),
    ),
  );
}

export async function untieThread(row: WorkRowView, thread: ScopedThreadRef): Promise<Kept> {
  return kept(
    await change(
      workEnvironment.untie,
      { number: row.number, ...idsOf(thread) },
      (_nothing, products) => !isTied(products, row.number, thread),
    ),
  );
}
