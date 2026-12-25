// oxlint-disable-next-line effecttsgo/node-builtin-import -- the editor publishes from the native exchange's Promise callback.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_MEMORY_BYTES, PROJECT_NOTE_BYTES } from "@t3tools/contracts/project";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as Memory from "./ProjectMemory.ts";
import * as Exchange from "./ProjectMemoryExchange.ts";

const projectId = ProjectId.make("project:one");
const index = { projectId, name: "MEMORY.md" };

it("caps the normalized index at the earlier line or UTF-8 byte boundary", () => {
  const lines = Array.from({ length: 200 }, (_, line) => `line ${line}`);
  assert.deepEqual(Memory.boundIndex(lines.join("\r\n")), {
    content: lines.join("\n"),
    truncated: false,
  });
  assert.deepEqual(Memory.boundIndex([...lines, "too many"].join("\r")), {
    content: lines.join("\n"),
    truncated: true,
  });
  const terminated = "a\n".repeat(200);
  assert.deepEqual(Memory.boundIndex(terminated), { content: terminated, truncated: false });
  assert.isTrue(Memory.boundIndex(terminated + "\n").truncated);
  const exact = "🦀".repeat(PROJECT_MEMORY_BYTES / 4);
  assert.deepEqual(Memory.boundIndex(exact), { content: exact, truncated: false });
  assert.deepEqual(Memory.boundIndex("a" + exact), {
    content: "a" + exact.slice(2),
    truncated: true,
  });
});

it.layer(NodeServices.layer)("Project memory", (it) => {
  it.effect(
    "persists bounded Markdown, loads standing instructions before the index, and keeps topics opt-in",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const base = path.join(root, "project-memory", Memory.revisionOf(projectId));
        assert.equal(yield* Memory.bootstrap(root, projectId), "");
        const saved = yield* Memory.write(root, {
          ...index,
          content: "Only this",
          revision: null,
        });
        assert.isFalse(saved.truncated);
        assert.equal(saved.storagePath, path.join(base, index.name));
        const reopened = yield* Memory.read(root, index);
        assert.equal(reopened.storagePath, saved.storagePath);
        assert.equal(yield* fs.readFileString(reopened.storagePath!), saved.content);
        yield* Memory.write(root, {
          projectId,
          name: "INSTRUCTIONS.md",
          revision: null,
          content: "Always test",
        });
        yield* Memory.write(root, {
          projectId,
          name: "decisions.md",
          revision: null,
          content: "Full memo",
        });
        const initial = yield* Memory.bootstrap(root, projectId);
        assert.match(initial, /Always test.*Only this/s);
        assert.notInclude(initial, "Full memo");
        assert.deepEqual((yield* Memory.read(root, index)).topics, ["decisions.md"]);
        assert.equal(
          (yield* Memory.read(root, { projectId, name: "decisions.md" })).content,
          "Full memo",
        );
        assert.equal(yield* Memory.bootstrap(root, ProjectId.make("project:two")), "");
        yield* fs.writeFileString(path.join(base, index.name), "z".repeat(PROJECT_NOTE_BYTES + 1));
        assert.include(yield* Memory.bootstrap(root, projectId), "truncated");
        assert.lengthOf((yield* Memory.read(root, index)).content, PROJECT_MEMORY_BYTES);
      }),
  );

  it.effect(
    "serializes competing creates and edits and rejects stale revisions without losing a writer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        for (const round of ["create", "edit"]) {
          const { revision } = yield* Memory.read(root, index);
          const outcomes = yield* Effect.forEach(
            ["left", "right"],
            (side) =>
              Memory.write(root, {
                ...index,
                revision,
                content: `${round}-${side}`.repeat(900),
              }).pipe(Effect.result),
            { concurrency: "unbounded" },
          );
          const saved = outcomes.filter(Result.isSuccess);
          assert.lengthOf(saved, 1);
          const failed = outcomes.filter(Result.isFailure);
          assert.lengthOf(failed, 1);
          assert.include(failed[0]!.failure.message, "Reload");
          assert.deepEqual(yield* Memory.read(root, index), saved[0]!.success);
        }
      }),
  );

  it.effect("rejects oversize drafts and partial edits without losing unseen decisions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = path.join(root, "project-memory", Memory.revisionOf(projectId), index.name);
      const saved = yield* Memory.write(root, { ...index, content: "original", revision: null });
      for (const content of ["a\n".repeat(200) + "IMPORTANT_DECISION", "🦀".repeat(5000)]) {
        const error = yield* Memory.write(root, {
          ...index,
          content,
          revision: saved.revision,
        }).pipe(Effect.flip);
        assert.include(error.message, file);
        assert.equal(yield* fs.readFileString(file), "original");
      }
      const outside = "a\n".repeat(200) + "IMPORTANT_DECISION";
      yield* fs.writeFileString(file, outside);
      const loaded = yield* Memory.read(root, index);
      assert.isTrue(loaded.truncated);
      assert.equal(loaded.storagePath, file);
      yield* Memory.write(root, {
        ...index,
        revision: loaded.revision,
        content: "x" + loaded.content.slice(1),
      }).pipe(Effect.flip);
      assert.equal(yield* fs.readFileString(file), outside);
      assert.notInclude(yield* Memory.bootstrap(root, projectId), "IMPORTANT_DECISION");
    }),
  );

  it.effect(
    "identifies externally oversized instructions and topic files by their server path",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        yield* Memory.write(root, { ...index, content: "Index", revision: null });
        for (const name of ["INSTRUCTIONS.md", "decisions.md"]) {
          const file = path.join(root, "project-memory", Memory.revisionOf(projectId), name);
          yield* fs.writeFileString(file, "x".repeat(PROJECT_NOTE_BYTES + 1));
          const error = yield* Memory.read(root, { projectId, name }).pipe(Effect.flip);
          assert.include(error.message, file);
          assert.include(error.message, "64 KiB");
          if (name === "INSTRUCTIONS.md") {
            const bootstrapError = yield* Memory.bootstrap(root, projectId).pipe(Effect.flip);
            assert.include(bootstrapError.message, file);
          }
        }
      }),
  );

  it.effect("recovers interrupted publication on bootstrap, read and write", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const directory = path.join(root, "project-memory", Memory.revisionOf(projectId));
      for (const name of ["INSTRUCTIONS.md", "MEMORY.md", "notes.md"]) {
        const input = { projectId, name };
        const original = yield* Memory.write(root, {
          ...input,
          content: "committed",
          revision: null,
        });
        const live = path.join(directory, name);
        const pending = path.join(directory, `.${name}.1.${original.revision}.pending`);
        const staged = path.join(directory, `.${name}.t3-tmp`);
        yield* fs.writeFileString(staged, "unpublished");
        yield* fs.link(live, pending);
        assert.deepEqual(yield* Memory.read(root, input), original);
        assert.isFalse(yield* fs.exists(pending));
        yield* fs.writeFileString(staged, "unpublished");
        yield* fs.rename(live, pending);
        if (name === "INSTRUCTIONS.md")
          assert.include(yield* Memory.bootstrap(root, projectId), "committed");
        if (name === "notes.md") {
          yield* Memory.write(root, { ...input, revision: original.revision, content: "new note" });
          assert.equal(yield* fs.readFileString(live), "new note");
          continue;
        }
        assert.equal((yield* Memory.read(root, input)).revision, original.revision);
        yield* fs.writeFileString(staged, "published");
        yield* fs.rename(live, pending);
        yield* fs.link(staged, live);
        assert.equal((yield* Memory.read(root, input)).content, "published");
        assert.isFalse(yield* fs.exists(staged));
      }
    }),
  );

  it.effect(
    "keeps a late editor write to a displaced inode and blocks access until reconciled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const directory = path.join(root, "project-memory", Memory.revisionOf(projectId));
        const live = path.join(directory, index.name);
        const original = yield* Memory.write(root, {
          ...index,
          revision: null,
          content: "initial",
        });
        const saved = yield* Effect.scoped(
          Effect.gen(function* () {
            const editor = yield* fs.open(live, { flag: "r+" });
            let next = original;
            for (let i = 1; i <= 8; i++) {
              next = yield* Memory.write(root, {
                ...index,
                revision: next.revision,
                content: `server edit ${i}`,
              });
            }
            yield* editor.truncate(0);
            yield* editor.writeAll(new TextEncoder().encode("editor edit"));
            yield* editor.sync;
            return next;
          }),
        );
        yield* TestClock.adjust("25 hours");
        const conflict = yield* Memory.read(root, index).pipe(Effect.flip);
        const history = (yield* fs.readDirectory(directory)).find((name) =>
          name.endsWith(`.${original.revision}.bak`),
        );
        assert.isDefined(history);
        assert.include(conflict.message, path.join(directory, history));
        assert.include(conflict.message, "Conflicting external edit");
        yield* Memory.bootstrap(root, projectId).pipe(Effect.flip);
        yield* Memory.write(root, {
          ...index,
          content: "overwrite",
          revision: saved.revision,
        }).pipe(Effect.flip);
        assert.equal(yield* fs.readFileString(live), "server edit 8");
        assert.equal(yield* fs.readFileString(path.join(directory, history)), "editor edit");
        yield* fs.rename(path.join(directory, history), path.join(root, "recovered.md"));
        assert.deepEqual(yield* Memory.read(root, index), saved);
      }),
  );

  it.effect("prunes verified history only beyond both the time and version protections", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const directory = path.join(root, "project-memory", Memory.revisionOf(projectId));
      const versions = () =>
        fs
          .readDirectory(directory)
          .pipe(Effect.map((entries) => entries.filter((name) => name.endsWith(".bak"))));
      let file = yield* Memory.write(root, { ...index, revision: null, content: "first" });
      const original = file.revision;
      for (let i = 1; i <= 66; i++) {
        file = yield* Memory.write(root, { ...index, revision: file.revision, content: String(i) });
      }
      const recent = yield* versions();
      assert.lengthOf(recent, 66);
      const oldest = path.join(
        directory,
        recent.find((name) => name.endsWith(`.${original}.bak`))!,
      );
      yield* TestClock.adjust("25 hours");
      yield* fs.writeFileString(oldest, "late edit");
      const save = Memory.write(root, {
        ...index,
        revision: file.revision,
        content: "after grace",
      });
      const conflict = yield* save.pipe(Effect.flip);
      assert.include(conflict.message, "Conflicting external edit");
      assert.equal(yield* fs.readFileString(oldest), "late edit");
      yield* fs.rename(oldest, path.join(root, "recovered.md"));
      yield* save;
      assert.lengthOf(yield* versions(), 64);
    }),
  );

  it.effect("preserves an editor's atomic publish immediately before T3 replaces live", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const directory = path.join(root, "project-memory", Memory.revisionOf(projectId));
      const live = path.join(directory, index.name);
      const editor = path.join(directory, "editor.tmp");
      const first = yield* Memory.write(root, { ...index, content: "first", revision: null });
      yield* fs.writeFileString(editor, "second (external)");
      const replace = Exchange.replace;
      using publish = vi.spyOn(Exchange, "replace").mockImplementationOnce(async (...args) => {
        await NodeFSP.rename(editor, live);
        return replace(...args);
      });
      const conflict = yield* Memory.write(root, {
        ...index,
        content: "third (T3)",
        revision: first.revision,
      }).pipe(Effect.flip);
      assert.equal(publish.mock.calls.length, 1);
      assert.include(conflict.message, "Conflicting external edit");
      const backup = (yield* fs.readDirectory(directory)).find((name) => name.endsWith(".bak"));
      assert.isDefined(backup);
      assert.include(conflict.message, path.join(directory, backup));
      assert.equal(yield* fs.readFileString(path.join(directory, backup)), "second (external)");
      assert.equal(yield* fs.readFileString(live), "third (T3)");
      assert.include(
        (yield* Memory.read(root, index).pipe(Effect.flip)).message,
        path.join(directory, backup),
      );
    }),
  );

  it.effect("keeps the live path continuously readable during atomic replacements", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      for (const name of ["MEMORY.md", "notes.md"]) {
        const live = path.join(root, "project-memory", Memory.revisionOf(projectId), name);
        const input = { projectId, name };
        const initial = yield* Memory.write(root, {
          ...input,
          revision: null,
          content: "version 0",
        });
        yield* Effect.all(
          [
            Effect.gen(function* () {
              let saved = initial;
              for (let i = 1; i <= 8; i++) {
                saved = yield* Memory.write(root, {
                  ...input,
                  revision: saved.revision,
                  content: `version ${i}`,
                });
              }
            }),
            Effect.forEach(
              Array.from({ length: 256 }),
              () =>
                fs
                  .readFileString(live)
                  .pipe(
                    Effect.tap((text) => Effect.sync(() => assert.match(text, /^version [0-8]$/))),
                  ),
              { discard: true },
            ),
          ],
          { concurrency: 2 },
        );
      }
    }),
  );

  it.effect("uses the same raw byte cap for CRLF indexes on disk and in drafts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = path.join(root, "project-memory", Memory.revisionOf(projectId), index.name);
      const content = "a".repeat(PROJECT_MEMORY_BYTES - 1) + "\r\n";
      yield* Memory.write(root, { ...index, revision: null, content }).pipe(Effect.flip);
      yield* fs.writeFileString(file, content);
      const preview = yield* Memory.read(root, index);
      assert.isTrue(preview.truncated);
      assert.equal(preview.revision, Memory.revisionOf(content));
      assert.isAtMost(new TextEncoder().encode(preview.content).length, PROJECT_MEMORY_BYTES);
      assert.include(yield* Memory.bootstrap(root, projectId), "truncated");
    }),
  );

  it.effect("preserves direct editor saves and rejects concurrent conflicting writes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = path.join(root, "project-memory", Memory.revisionOf(projectId), index.name);
      const saved = yield* Memory.write(root, { ...index, content: "original", revision: null });

      // Direct external edit invalidates the caller's revision and is preserved on disk.
      yield* fs.writeFileString(file, "edited externally");
      const conflict = yield* Memory.write(root, {
        ...index,
        revision: saved.revision,
        content: "server",
      }).pipe(Effect.flip);
      assert.include(conflict.message, "Reload");
      assert.equal(yield* fs.readFileString(file), "edited externally");

      // Concurrent writes sharing the same revision allow only one winner.
      const loaded = yield* Memory.read(root, index);
      const [first, second] = yield* Effect.all(
        [
          Effect.result(
            Memory.write(root, { ...index, revision: loaded.revision, content: "writer-a" }),
          ),
          Effect.result(
            Memory.write(root, { ...index, revision: loaded.revision, content: "writer-b" }),
          ),
        ],
        { concurrency: "unbounded" },
      );
      assert.notEqual(Result.isSuccess(first), Result.isSuccess(second));
      const winner = Result.isSuccess(first) ? "writer-a" : "writer-b";
      assert.equal(yield* fs.readFileString(file), winner);
    }),
  );

  it.effect("rejects traversal, links, aliases and oversized topics", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      for (const name of [
        "../x.md",
        "/x.md",
        "notes\\x.md",
        "a/../b.md",
        "INSTRUCTIONS.MD",
        "memory.md",
        "con.md",
        "bad.md\u0000",
      ]) {
        const error = yield* Memory.write(root, {
          projectId,
          name,
          revision: null,
          content: "x",
        }).pipe(Effect.flip);
        assert.include(error.message, "lowercase");
        yield* Memory.read(root, { projectId, name }).pipe(Effect.flip);
      }
      yield* Memory.write(root, {
        projectId,
        name: "large.md",
        content: "あ".repeat(30000),
        revision: null,
      }).pipe(Effect.flip);
      const outside = path.join(root, "outside");
      yield* fs.writeFileString(outside, "private");
      const base = path.join(root, "project-memory", Memory.revisionOf(projectId));
      yield* fs.symlink(outside, path.join(base, "link.md"));
      yield* Memory.read(root, { projectId, name: "link.md" }).pipe(Effect.flip);
      yield* Memory.write(root, {
        projectId,
        name: "link.md",
        revision: null,
        content: "changed",
      }).pipe(Effect.flip);
      assert.equal(yield* fs.readFileString(outside), "private");
      yield* fs.link(outside, path.join(base, index.name));
      yield* Memory.read(root, index).pipe(Effect.flip);
      yield* Memory.write(root, {
        ...index,
        revision: Memory.revisionOf("private"),
        content: "replaced",
      }).pipe(Effect.flip);
      yield* Memory.bootstrap(root, projectId).pipe(Effect.flip);
      assert.equal(yield* fs.readFileString(outside), "private");
      const linkedProject = ProjectId.make("project:linked");
      yield* fs.symlink(base, path.join(root, "project-memory", Memory.revisionOf(linkedProject)));
      yield* Memory.bootstrap(root, linkedProject).pipe(Effect.flip);
    }),
  );
});
