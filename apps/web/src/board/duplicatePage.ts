import { duplicatePageFile as duplicate } from "@t3tools/client-runtime/preview/canvas-files";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";

export function duplicatePageFile(
  input: Omit<Parameters<typeof duplicate>[0], "registry" | "projects">,
) {
  return duplicate({ ...input, registry: appAtomRegistry, projects: projectEnvironment });
}
