import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import type { ProjectReadFileResult } from "@t2code/contracts/project";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

const projectFile = vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    query: Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(AsyncResult.initial()),
  };
});

vi.mock("~/state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  const { query } = await projectFile;
  const optimistic = Atom.make<{ data: ProjectReadFileResult } | null>(null);
  return {
    projectEnvironment: {
      readFile: () => query,
      optimisticFile: () => optimistic,
    },
  };
});

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { peekT2ProjectFile, readT2ProjectFile } from "./t2ProjectFileDefaults";

const environmentId = EnvironmentId.make("environment-1");

function t2Json(contents: string): ProjectReadFileResult {
  return { relativePath: "t2.json", contents, byteLength: contents.length, truncated: false };
}

describe("peekT2ProjectFile", () => {
  it.each([
    [
      "after a read",
      AsyncResult.success(t2Json('{"defaultThreadEnvMode":"local"}')),
      { defaultThreadEnvMode: "local" },
    ],
    [
      "while a refresh is in flight",
      AsyncResult.waiting(AsyncResult.success(t2Json('{"defaultThreadEnvMode":"local"}'))),
      undefined,
    ],
  ])("returns the cached file %s", async (_, result, expected) => {
    appAtomRegistry.set((await projectFile).query, result);
    expect(peekT2ProjectFile(environmentId, "/repo")).toEqual(expected);
  });
});

describe("readT2ProjectFile", () => {
  const cached = t2Json('{"defaultThreadEnvMode":"worktree"}');

  it.each([
    [
      "takes a refresh that finds no file",
      AsyncResult.success({ ...cached, contents: "", exists: false }),
      null,
    ],
    [
      "keeps the last file when a refresh fails",
      AsyncResult.failure<ProjectReadFileResult, never>(Cause.die("read failed"), {
        previousSuccess: Option.some(AsyncResult.success(cached)),
      }),
      { defaultThreadEnvMode: "worktree" },
    ],
  ])("%s", async (_, settled, expected) => {
    const { query } = await projectFile;
    appAtomRegistry.set(query, AsyncResult.waiting(AsyncResult.success(cached)));
    const read = readT2ProjectFile(environmentId, "/repo");
    appAtomRegistry.set(query, settled);
    await expect(read).resolves.toEqual(expected);
  });
});
