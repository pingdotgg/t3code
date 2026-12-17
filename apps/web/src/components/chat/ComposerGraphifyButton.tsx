import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { formatGraphContext } from "@t3tools/shared/graphifyContext";
import { useGT } from "gt-react";
import { useState } from "react";

import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";
import { cn } from "~/lib/utils";
import { toastManager } from "../ui/toast";

export function ComposerGraphifyButton({
  environmentId,
  projectId,
  hasPrompt,
  getPrompt,
  size,
  onInsertText,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  hasPrompt: boolean;
  getPrompt: () => string;
  size: "sm" | "xs";
  onInsertText: (text: string) => void;
}) {
  const gt = useGT();
  const query = useAtomCommand(projectEnvironment.graphifyQuery, { reportFailure: false });
  const allowed = useAtomValue(projectEnvironment.graphifyQuery.permissionAtom(environmentId));
  const [running, setRunning] = useState(false);
  if (!allowed) return null;

  const fail = (description: string) =>
    toastManager.add({ type: "error", title: gt`Graph context failed`, description });

  const run = async () => {
    const text = getPrompt().trim().slice(0, 500);
    setRunning(true);
    const result = await query({ environmentId, input: { projectId, query: text } });
    setRunning(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        fail(error instanceof Error ? error.message : gt`An error occurred.`);
      }
      return;
    }
    const { status, output, truncated } = result.value;
    if (status === "missingGraph") return fail(gt`This project has no graphify-out/graph.json.`);
    if (status === "missingGraphify") return fail(gt`graphify is not installed or not on PATH.`);
    if (output === "") return fail(gt`graphify returned no matches.`);
    onInsertText(formatGraphContext(output, truncated));
  };

  return (
    <button
      type="button"
      data-composer-graphify-button
      disabled={running || !hasPrompt}
      onClick={() => void run()}
      className={cn(
        "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50",
        size === "xs" ? "text-xs" : "text-sm",
      )}
    >
      {running ? gt`Graphing...` : gt`Graph`}
    </button>
  );
}
