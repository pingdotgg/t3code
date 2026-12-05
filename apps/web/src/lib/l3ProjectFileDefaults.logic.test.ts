import { EnvironmentId, type ProjectReadFileResult } from "@l3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const projectFile = vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    query: Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(AsyncResult.initial()),
    legacy: Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(AsyncResult.initial()),
  };
});

vi.mock("~/state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  const { query, legacy } = await projectFile;
  const optimistic = Atom.make<{ data: ProjectReadFileResult } | null>(null);
  return {
    projectEnvironment: {
      readFile: ({ input }: { input: { relativePath: string } }) =>
        input.relativePath === "t3.json" ? legacy : query,
      optimisticFile: () => optimistic,
    },
  };
});

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { peekL3ProjectFile, readL3ProjectFile } from "./l3ProjectFileDefaults";

const environmentId = EnvironmentId.make("environment-1");

function l3Json(contents: string): ProjectReadFileResult {
  return { relativePath: "l3.json", contents, byteLength: contents.length, truncated: false };
}

it("uses the legacy file only when the current file is missing", async () => {
  const { query, legacy } = await projectFile;
  const missing = { ...l3Json(""), exists: false };
  const legacyFile = { ...l3Json('{"defaultThreadEnvMode":"worktree"}'), relativePath: "t3.json" };
  appAtomRegistry.set(query, AsyncResult.success(missing));
  appAtomRegistry.set(legacy, AsyncResult.success(legacyFile));
  expect(peekL3ProjectFile(environmentId, "/repo")).toEqual({ defaultThreadEnvMode: "worktree" });
  await expect(readL3ProjectFile(environmentId, "/repo")).resolves.toEqual({
    defaultThreadEnvMode: "worktree",
  });

  appAtomRegistry.set(query, AsyncResult.success(l3Json("{}")));
  expect(peekL3ProjectFile(environmentId, "/repo")).toEqual({});
  await expect(readL3ProjectFile(environmentId, "/repo")).resolves.toEqual({});
});

describe("peekL3ProjectFile", () => {
  it.each([
    [
      "after a read",
      AsyncResult.success(l3Json('{"defaultThreadEnvMode":"local"}')),
      { defaultThreadEnvMode: "local" },
    ],
    [
      "while a refresh is in flight",
      AsyncResult.waiting(AsyncResult.success(l3Json('{"defaultThreadEnvMode":"local"}'))),
      undefined,
    ],
  ])("returns the cached file %s", async (_, result, expected) => {
    appAtomRegistry.set((await projectFile).query, result);
    expect(peekL3ProjectFile(environmentId, "/repo")).toEqual(expected);
  });
});

describe("readL3ProjectFile", () => {
  const cached = l3Json('{"defaultThreadEnvMode":"worktree"}');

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
    const { query, legacy } = await projectFile;
    appAtomRegistry.set(legacy, AsyncResult.success({ ...l3Json(""), exists: false }));
    appAtomRegistry.set(query, AsyncResult.waiting(AsyncResult.success(cached)));
    const read = readL3ProjectFile(environmentId, "/repo");
    appAtomRegistry.set(query, settled);
    await expect(read).resolves.toEqual(expected);
  });

  it("keeps the last file when a refresh never answers", async () => {
    vi.useFakeTimers();
    try {
      appAtomRegistry.set(
        (await projectFile).query,
        AsyncResult.waiting(AsyncResult.success(cached)),
      );
      const read = readL3ProjectFile(environmentId, "/repo");
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(read).resolves.toEqual({ defaultThreadEnvMode: "worktree" });
    } finally {
      vi.useRealTimers();
    }
  });
});
