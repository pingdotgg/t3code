import { EnvironmentId, ProjectId, type ProjectCloneSnapshot } from "@t3tools/contracts";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult, type Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { addProjectToMachine, withDecodedBom } from "./addProjectToMachine";

const { clonesAtom, startReply, startHandled } = vi.hoisted(() => ({
  clonesAtom: { current: null as Atom.Writable<ReadonlyArray<ProjectCloneSnapshot>> | null },
  startReply: { projectId: "" },
  startHandled: { resolve: () => {} },
}));

vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return {
    executeAtomQuery: vi.fn(),
    squashAtomCommandFailure: vi.fn(),
    runAtomCommand: vi.fn(async () =>
      AsyncResult.success({ projectId: startReply.projectId, cwd: "/work/repo" }),
    ),
  };
});
vi.mock("../state/projectClones", async () => {
  const { Atom } = await import("effect/reactivity");
  clonesAtom.current = Atom.make<ReadonlyArray<ProjectCloneSnapshot>>([]);
  return { environmentProjectClonesAtom: () => clonesAtom.current };
});
vi.mock("../state/sourceControl", () => ({ sourceControlEnvironment: {} }));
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
  it("waits for the new clone when the start reply beats the list for a reused project", async () => {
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
    const atom = clonesAtom.current!;
    appAtomRegistry.set(atom, [snapshot("failed", "2026-12-09T10:00:00.000Z", 7)]);
    const handled = new Promise<void>((resolve) => {
      startHandled.resolve = resolve;
    });

    const added = addProjectToMachine(
      {
        source: { environmentId: EnvironmentId.make("source"), cwd: "/src/repo" },
        subdirectory: "",
        target: { environmentId: EnvironmentId.make("target"), label: "Target" },
        projectId: ProjectId.make("project-requested"),
        title: "repo",
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        files: [],
      },
      { waitUntilReady: true },
    );
    await handled;
    appAtomRegistry.set(atom, [snapshot("running", "2026-12-09T10:05:00.000Z", 8)]);
    appAtomRegistry.set(atom, [snapshot("done", "2026-12-09T10:05:00.000Z", 9)]);

    await expect(added).resolves.toBe(reusedId);
  });

  const atRoot = { cwd: "/work/repo", relativePath: "apps/web/.env" };
  it.each([
    [
      "at its subdirectory once the root is not a workspace",
      "workspace_path_outside_root",
      [atRoot, { cwd: "/work/repo/apps/web", relativePath: ".env" }],
    ],
    ["from the repository root when the project opened there", null, [atRoot]],
    // The subdirectory links out of the checkout: the refused write is not retried through it.
    ["nowhere when the path leaves the checkout", "resolved_path_outside_root", [atRoot]],
  ])("copies a nested project's files without overwriting, %s", async (_name, failure, writes) => {
    const nestedId = ProjectId.make("project-nested");
    startReply.projectId = nestedId;
    appAtomRegistry.set(clonesAtom.current!, []);
    vi.mocked(runAtomCommand).mockClear();
    if (failure) {
      vi.mocked(squashAtomCommandFailure).mockReturnValue({ failure });
      vi.mocked(runAtomCommand)
        .mockImplementationOnce(async () =>
          AsyncResult.success({ projectId: nestedId, cwd: "/work/repo" }),
        )
        .mockImplementationOnce(async () => AsyncResult.failure(Cause.fail(new Error("Refused"))));
    }
    vi.mocked(executeAtomQuery).mockResolvedValueOnce(
      AsyncResult.success({ contents: "TOKEN=1\n", byteLength: 8, truncated: false }) as never,
    );
    const handled = new Promise<void>((resolve) => {
      startHandled.resolve = resolve;
    });
    const added = addProjectToMachine(
      {
        source: { environmentId: EnvironmentId.make("source"), cwd: "/src/repo/apps/web" },
        subdirectory: "apps/web",
        target: { environmentId: EnvironmentId.make("target"), label: "Target" },
        projectId: nestedId,
        title: "web",
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        files: [".env"],
      },
      { waitUntilReady: true },
    );
    await handled;
    appAtomRegistry.set(clonesAtom.current!, [
      {
        projectId: nestedId,
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        repository: null,
        phase: "done",
        stage: "checkout",
        percent: 100,
        detail: null,
        error: null,
        startedAt: "2026-12-09T11:00:00.000Z",
        endedAt: "2026-12-09T11:00:00.000Z",
        sequence: 1,
      },
    ]);
    const outcome = await added.then(
      () => "copied",
      () => "failed",
    );

    expect(outcome).toBe(failure === "resolved_path_outside_root" ? "failed" : "copied");
    const [start, ...writeCalls] = vi.mocked(runAtomCommand).mock.calls;
    expect(start?.[2]).toMatchObject({ input: { adoptExistingCheckout: true } });
    expect(writeCalls.map((call) => call[2])).toMatchObject(
      writes.map((write) => ({ input: { ...write, overwrite: false } })),
    );
  });
});
