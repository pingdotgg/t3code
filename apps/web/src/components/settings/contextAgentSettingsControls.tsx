import type { ContextAgentAppSettingsCommand } from "@t3tools/contracts";
import type { ReactNode } from "react";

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
