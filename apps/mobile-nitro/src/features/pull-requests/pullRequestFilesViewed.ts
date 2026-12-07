import { AsyncResult } from "effect/reactivity";

type ViewedRead = AsyncResult.AsyncResult<unknown, unknown>;

export type ViewedPress = {
  readonly key: string;
  readonly viewed: boolean;
  /** The read the write's refresh started; unset while the write is in flight. */
  readonly landed?: ViewedRead;
};
type ViewedPresses = Readonly<Record<string, ViewedPress>>;

const replacedBy = (read: ViewedRead, press: ViewedPress) =>
  press.landed !== undefined &&
  read !== press.landed &&
  AsyncResult.isSuccess(read) &&
  !read.waiting;

/**
 * Drops presses a successful read after their write has replaced, for good: a later waiting or
 * failed read must not bring them back. Returns `presses` itself when none was replaced.
 */
export function unreplacedPresses(read: ViewedRead, presses: ViewedPresses): ViewedPresses {
  const kept = Object.entries(presses).filter(([, press]) => !replacedBy(read, press));
  return kept.length === Object.keys(presses).length ? presses : Object.fromEntries(kept);
}

export const pressedViewed = (key: string, press: ViewedPress | undefined) =>
  press?.key === key ? press.viewed : undefined;
