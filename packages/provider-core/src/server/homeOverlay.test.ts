import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { materializeHomeOverlay, type OverlayPolicy } from "./homeOverlay.ts";

const allowListPolicy: OverlayPolicy = {
  shared: () => [
    { name: "settings.json", adopt: { _tag: "Conflict" } },
    { name: "plugins", adopt: { _tag: "Conflict" }, ensureDirectory: true },
    { name: "credentials.json", adopt: { _tag: "Conflict" } },
  ],
  mustBeReal: ["credentials.json"],
  healIfLinked: [],
};

const makeHomes = Effect.fn("homeOverlay.test.makeHomes")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-home-overlay-" });
  return { sharedRoot: path.join(root, "shared"), accountDir: path.join(root, "account") };
});

const linkTarget = Effect.fn("homeOverlay.test.linkTarget")(function* (linkPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readLink(linkPath).pipe(Effect.orElseSucceed(() => undefined));
});

it.layer(NodeServices.layer)("materializeHomeOverlay", (it) => {
  describe("active overlay", () => {
    it.effect.skipIf(!symlinksSupported)(
      "links only the policy's entries and never its private names",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedRoot, accountDir } = yield* makeHomes();
          yield* fileSystem.makeDirectory(path.join(sharedRoot, "projects"), { recursive: true });

          yield* materializeHomeOverlay({
            sharedRoot,
            accountDir,
            policy: allowListPolicy,
          });

          expect(yield* linkTarget(path.join(accountDir, "settings.json"))).toBe(
            path.join(sharedRoot, "settings.json"),
          );
          expect(yield* fileSystem.exists(path.join(sharedRoot, "settings.json"))).toBe(false);
          expect(yield* linkTarget(path.join(accountDir, "plugins"))).toBe(
            path.join(sharedRoot, "plugins"),
          );
          expect((yield* fileSystem.stat(path.join(sharedRoot, "plugins"))).type).toBe("Directory");
          expect(yield* fileSystem.exists(path.join(accountDir, "projects"))).toBe(false);
          expect(yield* linkTarget(path.join(accountDir, "credentials.json"))).toBeUndefined();
        }),
    );

    it.effect.skipIf(!symlinksSupported)("rejects a linked private entry before linking", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sharedRoot, accountDir } = yield* makeHomes();
        yield* fileSystem.makeDirectory(accountDir, { recursive: true });
        yield* fileSystem.symlink(
          path.join(sharedRoot, "credentials.json"),
          path.join(accountDir, "credentials.json"),
        );

        const error = yield* materializeHomeOverlay({
          sharedRoot,
          accountDir,
          policy: allowListPolicy,
        }).pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "HomeOverlayPrivateEntrySymlinkError",
          entryName: "credentials.json",
        });
        expect(yield* fileSystem.exists(path.join(accountDir, "plugins"))).toBe(false);
      }),
    );

    it.effect.skipIf(!symlinksSupported)("changes nothing when run again", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { sharedRoot, accountDir } = yield* makeHomes();
        const overlay = { sharedRoot, accountDir, policy: allowListPolicy };
        yield* materializeHomeOverlay(overlay);

        const mutations: Array<string> = [];
        const recordingFileSystem: FileSystem.FileSystem = {
          ...fileSystem,
          symlink: (target, link) => {
            mutations.push(`symlink ${link}`);
            return fileSystem.symlink(target, link);
          },
          remove: (target, options) => {
            mutations.push(`remove ${target}`);
            return fileSystem.remove(target, options);
          },
        };
        yield* materializeHomeOverlay(overlay).pipe(
          Effect.provideService(FileSystem.FileSystem, recordingFileSystem),
        );

        expect(mutations).toEqual([]);
      }),
    );

    it.effect.skipIf(!symlinksSupported)("accepts a link a concurrent setup created first", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sharedRoot, accountDir } = yield* makeHomes();
        const racingFileSystem: FileSystem.FileSystem = {
          ...fileSystem,
          symlink: (target, link) =>
            fileSystem.symlink(target, link).pipe(Effect.andThen(fileSystem.symlink(target, link))),
        };

        yield* materializeHomeOverlay({
          sharedRoot,
          accountDir,
          policy: allowListPolicy,
        }).pipe(Effect.provideService(FileSystem.FileSystem, racingFileSystem));

        expect(yield* linkTarget(path.join(accountDir, "plugins"))).toBe(
          path.join(sharedRoot, "plugins"),
        );
      }),
    );
  });

  describe("directory adoption", () => {
    it.effect.skipIf(!symlinksSupported)(
      "moves an entry once, keeps one of two equal copies, and refuses different ones",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const homes = yield* makeHomes();
          const write = (root: string, name: string, contents: string) =>
            fs
              .makeDirectory(path.join(root, name), { recursive: true })
              .pipe(
                Effect.andThen(fs.writeFileString(path.join(root, name, "SKILL.md"), contents)),
              );
          yield* write(homes.accountDir, "only-here", "one");
          yield* write(homes.accountDir, "same", "equal");
          yield* write(homes.sharedRoot, "same", "equal");
          yield* fs.writeFileString(path.join(homes.sharedRoot, "same", ".DS_Store"), "finder");
          const move = { _tag: "Move" } as const;
          const overlay = (names: ReadonlyArray<string>) => ({
            ...homes,
            policy: {
              shared: () => names.map((name) => ({ name, adopt: move })),
              mustBeReal: [],
              healIfLinked: [],
            },
          });

          yield* materializeHomeOverlay(overlay(["only-here", "same"]));
          yield* materializeHomeOverlay(overlay(["only-here", "same"]));

          for (const name of ["only-here", "same"]) {
            expect(yield* linkTarget(path.join(homes.accountDir, name))).toBe(
              path.join(homes.sharedRoot, name),
            );
          }
          expect(
            yield* fs.readFileString(path.join(homes.sharedRoot, "only-here", "SKILL.md")),
          ).toBe("one");
          expect(yield* fs.readDirectory(homes.accountDir)).toHaveLength(2);

          yield* write(homes.accountDir, "differs", "account");
          yield* write(homes.sharedRoot, "differs", "shared");
          const error = yield* materializeHomeOverlay(overlay(["differs"])).pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "HomeOverlayEntryConflictError" });
          expect(yield* fs.readFileString(path.join(homes.accountDir, "differs", "SKILL.md"))).toBe(
            "account",
          );
          expect(yield* fs.readFileString(path.join(homes.sharedRoot, "differs", "SKILL.md"))).toBe(
            "shared",
          );

          // Equal bytes where only one copy runs; equal link text that lands on different files.
          yield* write(homes.accountDir, "mode", "same");
          yield* write(homes.sharedRoot, "mode", "same");
          yield* fs.chmod(path.join(homes.accountDir, "mode", "SKILL.md"), 0o755);
          for (const root of [homes.accountDir, homes.sharedRoot]) {
            yield* write(root, "escapes", "same");
            yield* fs.writeFileString(path.join(root, "outside.md"), root);
            yield* fs.symlink("../outside.md", path.join(root, "escapes", "linked.md"));
          }
          for (const name of ["mode", "escapes"]) {
            const differs = yield* materializeHomeOverlay(overlay([name])).pipe(Effect.flip);
            expect(differs).toMatchObject({ _tag: "HomeOverlayEntryConflictError" });
            expect(yield* linkTarget(path.join(homes.accountDir, name))).toBeUndefined();
          }

          // The discard path is the user's unless it holds what an earlier discard left.
          yield* write(homes.accountDir, "kept", "equal");
          yield* write(homes.sharedRoot, "kept", "equal");
          yield* write(homes.accountDir, ".kept.t3-discard", "mine");
          const occupied = yield* materializeHomeOverlay(overlay(["kept"])).pipe(Effect.flip);
          expect(occupied).toMatchObject({ _tag: "HomeOverlayEntryConflictError" });
          expect(
            yield* fs.readFileString(path.join(homes.accountDir, ".kept.t3-discard", "SKILL.md")),
          ).toBe("mine");
          expect(yield* linkTarget(path.join(homes.accountDir, "kept"))).toBeUndefined();
          yield* write(homes.accountDir, ".kept.t3-discard", "equal");
          yield* materializeHomeOverlay(overlay(["kept"]));
          expect(yield* linkTarget(path.join(homes.accountDir, "kept"))).toBe(
            path.join(homes.sharedRoot, "kept"),
          );
          expect(yield* fs.exists(path.join(homes.accountDir, ".kept.t3-discard"))).toBe(false);
        }),
    );
  });
});
