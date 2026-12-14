import { useNavigate } from "@tanstack/react-router";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import { pretend } from "./pretend";

/** Opens the thread an example names. A dev version filled with examples has it; others say so. */
export function useOpenThreadNamed() {
  const navigate = useNavigate();
  return (title: string) => {
    const shell = appAtomRegistry
      .get(environmentThreadShells.threadShellsAtom)
      .find((thread) => thread.title === title && thread.archivedAt === null);
    if (!shell) return pretend(title);
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: shell.environmentId, threadId: shell.id },
    });
  };
}
