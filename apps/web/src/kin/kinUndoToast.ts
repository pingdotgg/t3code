import { KIN_WORK_COPY } from "@t3tools/client-runtime/kin/kinWorkChanges";

import { toastManager } from "../components/ui/toast";

/** Says a change went through (`done`), or why not. */
export const toastKinDone = (done: string, why: string | null) =>
  toastManager.add(why === null ? { type: "success", title: done } : { type: "error", title: why });

/**
 * Says what was done, with Undo for `timeout` ms where there is a way back. Undo closes it, runs
 * `undo`, and says how that went: `undone`, or why not.
 */
export const toastKinUndo = (input: {
  readonly title: string;
  readonly timeout: number;
  readonly undo: (() => Promise<string | null>) | null;
  readonly undone: string;
}) => {
  const { undo } = input;
  const toast = toastManager.add({
    type: "success",
    timeout: input.timeout,
    title: input.title,
    ...(undo === null
      ? {}
      : {
          actionProps: {
            children: KIN_WORK_COPY.undo,
            onClick: () => {
              toastManager.close(toast);
              void undo().then((why) => toastKinDone(input.undone, why));
            },
          },
        }),
  });
};
