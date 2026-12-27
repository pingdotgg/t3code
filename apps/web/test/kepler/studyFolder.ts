import { ProjectWriteFileError } from "@t3tools/contracts/project";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Effect from "effect/Effect";
import { answerRpc } from "../fakeEnvironment";

type Read = { relativePath: string };
type Write = Read & { cwd: string; contents: string; ifRevisions?: readonly string[] };

/** The host's file calls over a map, with its rule for files that changed on disk. */
export function installStudyFolder(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const answers = [
    answerRpc(WS_METHODS.projectsReadFile, (input) => {
      const { relativePath } = input as Read;
      const contents = files.get(relativePath);
      return Effect.succeed({
        relativePath,
        contents: contents ?? "",
        byteLength: contents?.length ?? 0,
        truncated: false,
        exists: contents !== undefined,
      });
    }),
    answerRpc(WS_METHODS.projectsWriteFile, (input) => {
      const { cwd, relativePath, contents, ifRevisions } = input as Write;
      const now = files.get(relativePath);
      const accepted = [...(ifRevisions ?? []), fileContentRevision(contents)];
      if (ifRevisions && (now === undefined || !accepted.includes(fileContentRevision(now))))
        return Effect.fail(
          new ProjectWriteFileError({ cwd, relativePath, failure: "changed_on_disk" }),
        );
      files.set(relativePath, contents);
      return Effect.succeed({ relativePath });
    }),
  ];
  return {
    files,
    json: (name: string) => JSON.parse(files.get("Kepler/data/" + name) ?? "null"),
    [Symbol.dispose]: () => {
      for (const answer of answers) answer[Symbol.dispose]();
    },
  };
}
