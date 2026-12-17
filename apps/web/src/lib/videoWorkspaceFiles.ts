import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { projectEnvironment } from "../state/projects";

export function videoWorkspaceFiles(environmentId: EnvironmentId, cwd: string) {
  return {
    async read(relativePath: string) {
      const result = await executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.readFile({
          environmentId,
          input: { cwd, relativePath, allowMissing: true },
        }),
        { label: "Read video edit", reportFailure: false, refresh: true },
      );
      if (result._tag === "Failure" || result.value.truncated) throw new Error("Unavailable");
      return result.value.contents;
    },
    async finish(relativePath: string, text: string) {
      const result = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.writeFile,
        { environmentId, input: { cwd, relativePath, contents: { createBase64: btoa(text) } } },
        { label: "Record video result", reportFailure: false },
      );
      if (result._tag === "Failure") throw new Error("Unavailable");
    },
  };
}
