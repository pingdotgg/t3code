import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { createFilesystemEnvironmentAtoms } from "./filesystem.ts";

const commands = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock("./runtime.ts", () => ({
  createEnvironmentRpcCommand: (_runtime: unknown, options: Record<string, unknown>) => {
    commands.set(options.label as string, options);
    return {};
  },
  // Each query key stands for its cached atom, so a refresh shows which listing it hit.
  createEnvironmentRpcQueryAtomFamily:
    (_runtime: unknown, options: { readonly label: string }) => (key: unknown) =>
      `${options.label} ${JSON.stringify(key)}`,
}));

type OnSettled = (
  target: { readonly environmentId: EnvironmentId; readonly input: unknown },
  registry: AtomRegistry.AtomRegistry,
  exit: Exit.Exit<{ readonly path: string }, unknown>,
) => Effect.Effect<void>;

const environmentId = EnvironmentId.make("environment-1");
const input = { parentPath: "src", name: "new", cwd: "/workspace" };

const refreshedListings = Effect.fn(function* (
  exit: Exit.Exit<{ readonly path: string }, unknown>,
) {
  createFilesystemEnvironmentAtoms(
    {} as unknown as Parameters<typeof createFilesystemEnvironmentAtoms>[0],
  );
  const onSettled = commands.get("environment-data:filesystem:create-directory")
    ?.onSettled as OnSettled;
  const refresh = vi.fn();
  yield* onSettled(
    { environmentId, input },
    { refresh } as unknown as AtomRegistry.AtomRegistry,
    exit,
  );
  return refresh.mock.calls.map(([listing]) => listing as string);
});

const listing = (partialPath: string, cwd?: string) =>
  `environment-data:filesystem:browse ${JSON.stringify({ environmentId, input: { partialPath, cwd } })}`;

describe("createDirectory", () => {
  it.effect("refreshes the requested and resolved parent listings after a create", () =>
    Effect.gen(function* () {
      expect(yield* refreshedListings(Exit.succeed({ path: "/workspace/src/new" }))).toEqual(
        expect.arrayContaining([
          listing("src", "/workspace"),
          listing("src/", "/workspace"),
          listing("/workspace/src/", "/workspace"),
          listing("/workspace/src/"),
        ]),
      );
    }),
  );

  it.effect("refreshes the requested parent listing when the create fails", () =>
    Effect.gen(function* () {
      const refreshed = yield* refreshedListings(Exit.fail({ _tag: "TimedOut" }));

      expect(refreshed).toEqual(
        expect.arrayContaining([listing("src", "/workspace"), listing("src/", "/workspace")]),
      );
      expect(refreshed.every((key) => key.includes('"cwd":"/workspace"'))).toBe(true);
    }),
  );
});
