import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { m } from "~/i18n/messages";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";

export function reportBoardFailure(result: AtomCommandResult<unknown, unknown>, title: string) {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const description = errorDisplayMessage(squashAtomCommandFailure(result), m);
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      ...(description === null ? {} : { description }),
    }),
  );
}
