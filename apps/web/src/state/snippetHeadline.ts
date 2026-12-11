import { createEnvironmentRpcCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS, type ScopedThreadRef } from "@t3tools/contracts";
import { connectionAtomRuntime } from "../connection/runtime";
import { compactSnippetTitle } from "../lib/snippetTitle";
import { appAtomRegistry } from "../rpc/atomRegistry";

const command = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:snippet-title",
  tag: WS_METHODS.threadsGenerateSnippetTitle,
});

export async function generateSnippetHeadline(
  { environmentId, threadId }: ScopedThreadRef,
  text: string,
  heading?: string,
) {
  if (!appAtomRegistry.get(command.permissionAtom(environmentId))) return null;
  const result = await runAtomCommand(
    appAtomRegistry,
    command,
    {
      environmentId,
      input: {
        threadId,
        text: text.slice(0, 4096).trim(),
        ...(heading?.trim() ? { heading: heading.trim().slice(0, 256).trimEnd() } : {}),
      },
    },
    { reportFailure: false },
  );
  return result._tag === "Success" ? compactSnippetTitle(result.value.title) : null;
}
