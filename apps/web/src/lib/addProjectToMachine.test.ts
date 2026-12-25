import { EnvironmentId, ProjectId, type ProjectCloneSnapshot } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { addProjectToMachine, withDecodedBom } from "./addProjectToMachine";

const { clonesAtom, startReply, startHandled, writeFile, target } = vi.hoisted(() => ({
  clonesAtom: { current: null as Atom.Writable<ReadonlyArray<ProjectCloneSnapshot>> | null },
  startReply: { projectId: "" },
  startHandled: { resolve: () => {} },
  writeFile: vi.fn(),
  target: { projectRoot: "/work/repo" },
}));

vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  return {
    executeAtomQuery: vi.fn(async () =>
      AsyncResult.success({ contents: "KEY=1\n", byteLength: 6 }),
    ),
    squashAtomCommandFailure: vi.fn(),
    runAtomCommand: vi.fn(async (_registry: unknown, command: unknown, payload) => {
      if (command === "writeFile") {
        const { cwd } = payload.input;
        if (cwd !== target.projectRoot) {
          return AsyncResult.failure(Cause.fail(new Error(`'${cwd}' is not a registered project`)));
        }
        writeFile(payload);
        return AsyncResult.success(undefined);
      }
      return AsyncResult.success({ projectId: startReply.projectId, cwd: "/work/repo" });
    }),
  };
});
vi.mock("../state/projectClones", async () => {
  const { Atom } = await import("effect/reactivity");
  clonesAtom.current = Atom.make<ReadonlyArray<ProjectCloneSnapshot>>([]);
  return { environmentProjectClonesAtom: () => clonesAtom.current };
});
vi.mock("../state/sourceControl", () => ({
  sourceControlEnvironment: { startProjectClone: "startProjectClone" },
}));
vi.mock("../state/projects", () => ({
  projectEnvironment: { readFile: () => "readFile", writeFile: "writeFile" },
}));
vi.mock("../components/sourceControlAppAccessToast", () => ({
  suggestAppAccessForRemote: vi.fn(() => startHandled.resolve()),
}));

describe("withDecodedBom", () => {
  it.each([
    ["restores a BOM the read decoded away", "FOO=bar\n", 11, "\uFEFFFOO=bar\n"],
    ["leaves text without a BOM alone", "FOO=bar\n", 8, "FOO=bar\n"],
    ["counts multi-byte characters as bytes", "KEY=é€\n", 10, "KEY=é€\n"],
  ])("%s", (_name, contents, byteLength, expected) => {
    expect(withDecodedBom({ contents, byteLength })).toBe(expected);
  });
});

describe("addProjectToMachine", () => {
  it.each([
    [false, { contents: "KEY=1\n" }],
    [true, { contents: "KEY=1\n", encoding: "base64" }],
  ])(
    "waits for the new clone when the start reply beats the list for a reused project (base64: %s)",
    async (base64, written) => {
      const reusedId = ProjectId.make("project-reused");
      startReply.projectId = reusedId;
      const snapshot = (
        phase: ProjectCloneSnapshot["phase"],
        startedAt: string,
        sequence: number,
      ): ProjectCloneSnapshot => ({
        projectId: reusedId,
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        repository: null,
        phase,
        stage: "connecting",
        percent: null,
        detail: null,
        error: phase === "failed" ? "Authentication failed" : null,
        startedAt,
        endedAt: null,
        sequence,
      });
      writeFile.mockClear();
      const atom = clonesAtom.current!;
      appAtomRegistry.set(atom, [snapshot("done", "2026-12-09T10:00:00.000Z", 7)]);
      const handled = new Promise<void>((resolve) => {
        startHandled.resolve = resolve;
      });

      const added = await addProjectToMachine({
        source: { environmentId: EnvironmentId.make("source"), cwd: "/src/repo" },
        subdirectory: "",
        target: { environmentId: EnvironmentId.make("target"), label: "Target" },
        projectId: ProjectId.make("project-requested"),
        title: "repo",
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        files: [".env"],
        base64,
      });
      expect(added).toBe(reusedId);
      await handled;
      // The stale earlier clone is ignored until the new clone finishes.
      expect(writeFile).not.toHaveBeenCalled();
      appAtomRegistry.set(atom, [snapshot("running", "2026-12-09T10:05:00.000Z", 8)]);
      expect(writeFile).not.toHaveBeenCalled();
      appAtomRegistry.set(atom, [snapshot("done", "2026-12-09T10:05:00.000Z", 9)]);

      await vi.waitFor(() => expect(writeFile).toHaveBeenCalledOnce());
      expect(writeFile).toHaveBeenCalledWith({
        environmentId: "target",
        input: { cwd: "/work/repo", relativePath: ".env", ...written },
      });
    },
  );

  it.each([
    ["the project's own folder", "/work/repo/apps/web", ".env"],
    ["the repository root without that folder", "/work/repo", "apps/web/.env"],
  ])("copies a nested project's ignored files into %s", async (_name, cwd, relativePath) => {
    const projectId = ProjectId.make(`project-nested-${cwd}`);
    startReply.projectId = projectId;
    target.projectRoot = cwd;
    writeFile.mockClear();
    const handled = new Promise<void>((resolve) => {
      startHandled.resolve = resolve;
    });
    await addProjectToMachine({
      source: { environmentId: EnvironmentId.make("source"), cwd: "/src/repo/apps/web" },
      subdirectory: "apps/web",
      target: { environmentId: EnvironmentId.make("target"), label: "Target" },
      projectId,
      title: "web",
      remoteUrl: "https://github.com/acme/repo.git",
      destinationPath: "/work/repo",
      files: [".env"],
      base64: false,
    });
    await handled;
    appAtomRegistry.set(clonesAtom.current!, [
      {
        projectId,
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        repository: null,
        phase: "done",
        stage: "connecting",
        percent: null,
        detail: null,
        error: null,
        startedAt: "2026-12-09T10:00:00.000Z",
        endedAt: null,
        sequence: 1,
      },
    ]);

    await vi.waitFor(() => expect(writeFile).toHaveBeenCalledOnce());
    expect(writeFile.mock.calls[0]![0].input).toEqual({
      cwd,
      relativePath,
      contents: "KEY=1\n",
    });
  });
});
