export type ViewedPress = {
  readonly key: string;
  readonly viewed: boolean;
  /** Completed host reads when the write landed; unset while the write is in flight. */
  readonly readsAtWrite?: number;
};

/** A press shows on its own pull request until a host read completes after its write. */
export const pressedViewed = (key: string, reads: number, press: ViewedPress | undefined) =>
  press?.key === key && (press.readsAtWrite === undefined || press.readsAtWrite === reads)
    ? press.viewed
    : undefined;
