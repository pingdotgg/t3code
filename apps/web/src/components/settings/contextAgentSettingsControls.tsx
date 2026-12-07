import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ContextAgentAppSettingsCommand } from "@t3tools/contracts";
import { msg } from "gt-react";
import type { ReactNode } from "react";

import { m } from "../../i18n/messages";
import { toastManager } from "../ui/toast";

/** Sends one settings command; a failure is told in a toast and answers false. */
export type RunCommand = (
  command: ContextAgentAppSettingsCommand,
  failureTitle: string,
) => Promise<boolean>;

/** How every row of the context-agent settings page changes the app's settings. */
export interface Controls {
  readonly run: RunCommand;
  /** A command is under way, so no other can be sent. */
  readonly disabled: boolean;
}

/** Tells a failed command in a toast titled `failureTitle`; one cut off by leaving is not told. */
export function toastCommandFailure(
  result: AtomCommandResult<unknown, unknown>,
  failureTitle: string,
) {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add({
    type: "error",
    title: failureTitle,
    description:
      error instanceof Error
        ? (thrownErrorMessage(error, m) ?? error.message)
        : m(msg("The context-agent app did not carry out the change.")),
  });
}

export function SectionNotice(props: { readonly children: ReactNode }) {
  return (
    <div className="flex items-center gap-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
      {props.children}
    </div>
  );
}

/** The number typed, when it is a whole number. */
export const wholeNumber = (text: string) =>
  /^\d+$/.test(text.trim()) ? Number(text.trim()) : null;
