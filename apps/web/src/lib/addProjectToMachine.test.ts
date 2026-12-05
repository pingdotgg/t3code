import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  executeAtomQuery: vi.fn(),
  runAtomCommand: vi.fn(),
  readFile: Symbol("read-file"),
  writeFile: Symbol("write-file"),
  startProjectClone: Symbol("start-project-clone"),
}));

vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  executeAtomQuery: mocks.executeAtomQuery,
  runAtomCommand: mocks.runAtomCommand,
  squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
}));

vi.mock("../rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

vi.mock("../state/projectClones", async () => {
  const { Atom } = await import("effect/reactivity");
  const clones = Atom.make([{ projectId: "project-1", phase: "done" }]);
  return { environmentProjectClonesAtom: () => clones };
});

vi.mock("../state/projects", () => ({
  projectEnvironment: { readFile: () => mocks.readFile, writeFile: mocks.writeFile },
}));

vi.mock("../state/sourceControl", () => ({
  sourceControlEnvironment: { startProjectClone: mocks.startProjectClone },
}));

vi.mock("../components/sourceControlAppAccessToast", () => ({
  suggestAppAccessForRemote: () => undefined,
}));

import { addProjectToMachine } from "./addProjectToMachine";

describe("addProjectToMachine", () => {
  it("keeps a UTF-8 byte-order mark the source read decoded away", async () => {
    // The server's read decodes "\uFEFFFOO=bar\n" (11 bytes) to "FOO=bar\n".
    mocks.executeAtomQuery.mockResolvedValue({
      _tag: "Success",
      value: { relativePath: ".env", contents: "FOO=bar\n", byteLength: 11, truncated: false },
    });
    mocks.runAtomCommand.mockImplementation(async (_registry, command) =>
      command === mocks.startProjectClone
        ? { _tag: "Success", value: { projectId: "project-1", cwd: "/dest" } }
        : { _tag: "Success", value: {} },
    );

    await addProjectToMachine(
      {
        source: { environmentId: EnvironmentId.make("source"), cwd: "/src" },
        subdirectory: "",
        target: { environmentId: EnvironmentId.make("target"), label: "Target" },
        projectId: ProjectId.make("project-1"),
        title: "Project",
        remoteUrl: "https://example.test/repo.git",
        destinationPath: "/dest",
        files: [".env"],
      },
      { waitUntilReady: true },
    );

    const write = mocks.runAtomCommand.mock.calls.find(
      ([, command]) => command === mocks.writeFile,
    );
    expect(write?.[2].input.contents).toBe("\uFEFFFOO=bar\n");
  });
});
