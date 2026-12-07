import { AsyncResult } from "effect/reactivity";

type ViewedRead = AsyncResult.AsyncResult<unknown, unknown>;

export type ViewedPress = {
  readonly key: string;
  readonly viewed: boolean;
  /** The read the write's refresh started; unset while the write is in flight. */
  readonly landed?: ViewedRead;
};

/** A press shows on its own pull request until a successful read after its write replaces it. */
export function pressedViewed(key: string, read: ViewedRead, press: ViewedPress | undefined) {
  if (press?.key !== key) return undefined;
  const replaced =
    press.landed !== undefined &&
    read !== press.landed &&
    AsyncResult.isSuccess(read) &&
    !read.waiting;
  return replaced ? undefined : press.viewed;
}
