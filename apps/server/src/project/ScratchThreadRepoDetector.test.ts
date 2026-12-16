import {
  NodeId,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { detectScratchThreadRepository, spellPathViaHome } from "./ScratchThreadRepoDetector.ts";

const layerTest = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

const NOW = DateTime.makeUnsafe("2026-12-16T02:00:00Z");
const THREAD_ID = ThreadId.make("scratch-thread-1");
const CURRENT_RUN = RunId.make("run-current");
const PRIOR_RUN = RunId.make("run-prior");

let itemSeq = 0;

function makeFileChange(
  fileName: string,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "file_change" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "file_change" }> {
  return {
    id: TurnItemId.make(`item-${++itemSeq}`),
    threadId: THREAD_ID,
    runId: CURRENT_RUN,
    nodeId: NodeId.make("node-1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: itemSeq,
    status: "completed",
    title: null,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    type: "file_change",
    fileName,
    ...overrides,
  };
}

function makeCommandExecution(
  input: string,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> {
  return {
    id: TurnItemId.make(`item-${++itemSeq}`),
    threadId: THREAD_ID,
    runId: CURRENT_RUN,
    nodeId: NodeId.make("node-1"),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: itemSeq,
    status: "completed",
    title: null,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    type: "command_execution",
    input,
    exitCode: 0,
    ...overrides,
  };
}

const initRepo = Effect.fn("initRepo")(function* (
  dir: string,
  originUrl: string | null = "https://github.com/example/demo.git",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  yield* fileSystem.makeDirectory(dir, { recursive: true });
  yield* processRunner.run({
    command: "git",
    args: ["init", "-q", dir],
  });
  if (originUrl !== null) {
    yield* processRunner.run({
      command: "git",
      args: ["-C", dir, "remote", "add", "origin", originUrl],
    });
  }
  return yield* fileSystem.realPath(dir);
});

it.layer(layerTest)("ScratchThreadRepoDetector", (it) => {
  describe("detectScratchThreadRepository", () => {
    it.effect("matches file changes, shell wrappers, PowerShell wrappers, and PR links", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const processRunner = yield* ProcessRunner.ProcessRunner;
        const path = yield* Path.Path;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-scratch-detect-",
        });
        const scratchRoot = path.join(workspace, "scratch");
        yield* fileSystem.makeDirectory(scratchRoot, { recursive: true });

        const demo = yield* initRepo(
          path.join(workspace, "site"),
          "https://github.com/example/demo.git",
        );
        const sample = yield* initRepo(
          path.join(workspace, "sample"),
          "git@github.com:example/sample.git",
        );
        const gitlab = yield* initRepo(
          path.join(workspace, "gitlab-app"),
          "https://gitlab.com/acme/gitlab-app.git",
        );
        const localOnly = yield* initRepo(path.join(workspace, "local-only"), null);

        const change = makeFileChange(path.join(demo, "src/a.py"));
        const psCommand = makeCommandExecution(`Set-Location '${sample}'; bun test`);

        // Valid single file change + matching GitHub PR (case-insensitive)
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [change],
            latestRunId: CURRENT_RUN,
            pullRequests: [{ host: "github.com", repository: "Example/Demo" }],
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toEqual({
          root: demo,
          host: "github.com",
          repository: "example/demo",
          projectTitle: "demo",
        });

        // Mismatched PR repository rejects
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [change],
            latestRunId: CURRENT_RUN,
            pullRequests: [{ host: "github.com", repository: "example/elsewhere" }],
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();

        // Mixed checkouts across current and prior runs reject
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [change, psCommand],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [
              change,
              makeCommandExecution(`Set-Location '${sample}'; bun test`, { runId: PRIOR_RUN }),
            ],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();

        // Unrecognized command beside valid change rejects via locations check
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [change, makeCommandExecution(`cd ${sample}; custom-tool`)],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();

        // POSIX and PowerShell wrappers
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [
              makeCommandExecution(`/bin/bash -lc 'cd ${demo} && node --check index.js'`),
            ],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(demo);

        const psExe = JSON.stringify(
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        );
        const psScript = JSON.stringify(
          `Set-Location -LiteralPath "${sample}"; node --check index.js`,
        );
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [makeCommandExecution(`${psExe} -Command ${psScript}`)],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(sample);
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [
              makeCommandExecution(`pwsh -command ${JSON.stringify(`git -C ${demo} add .`)}`),
            ],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(demo);

        // Extra shell wrappers, flags, non-JSON PowerShell backslashes, direct pkg runners, and `=` paths
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [
              makeCommandExecution(`env FOO=1 /bin/bash -lc 'cd ${demo} && node --check index.js'`),
            ],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(demo);
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [makeCommandExecution(`dash -l -c 'cd ${demo} && node --check index.js'`)],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(demo);
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [
              makeCommandExecution(
                `pwsh -NoProfile -c "git -C '${sample}' commit -m 'fix \\\\user\\escape'"`,
              ),
            ],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(sample);
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [makeCommandExecution(`pnpm --dir ${demo} run typecheck`)],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(demo);

        // Plaintext git:// remote rejected even for recognized host
        const gitProtocolRepo = yield* initRepo(
          path.join(workspace, "git-proto"),
          "git://github.com/example/git-proto.git",
        );
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [makeFileChange(path.join(gitProtocolRepo, "index.ts"))],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();

        // Multiple remote.origin.url entries rejected
        const multiOriginRepo = yield* initRepo(
          path.join(workspace, "multi-origin"),
          "https://github.com/example/one.git",
        );
        yield* processRunner.run({
          command: "git",
          args: [
            "-C",
            multiOriginRepo,
            "remote",
            "set-url",
            "--add",
            "origin",
            "https://github.com/example/two.git",
          ],
        });
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [makeFileChange(path.join(multiOriginRepo, "index.ts"))],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();

        // Symlinked .git/config rejected
        const symlinkConfigRepo = yield* initRepo(
          path.join(workspace, "symlink-config"),
          "https://github.com/example/symlink-config.git",
        );
        const copiedConfig = path.join(workspace, "copied-git-config");
        const realConfigBytes = yield* fileSystem.readFileString(
          path.join(symlinkConfigRepo, ".git/config"),
        );
        yield* fileSystem.writeFileString(copiedConfig, realConfigBytes);
        yield* fileSystem.remove(path.join(symlinkConfigRepo, ".git/config"));
        yield* fileSystem.symlink(copiedConfig, path.join(symlinkConfigRepo, ".git/config"));
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [makeFileChange(path.join(symlinkConfigRepo, "index.ts"))],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();

        for (const invalid of [
          `${psExe} -File ${psScript}`,
          `other.exe -Command ${psScript}`,
          `${psExe} -Command ${psScript} extra`,
          `${psExe} -Command "bad\\q"`,
          `git -C ${demo} status`,
          `cd ${demo} && git -C ${sample} add .`,
          `cd ${demo} && pytest --rootdir=${sample}`,
        ]) {
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [makeCommandExecution(invalid)],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
            }),
          ).toBeNull();
        }

        // Direct commands, failed commands, non-current-run, relative path, deferredWork
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [psCommand],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(sample);
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [makeCommandExecution(`cd ${demo} && node --check index.js`)],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(demo);
        expect(
          (yield* detectScratchThreadRepository({
            turnItems: [makeCommandExecution(`git -C ${demo} add .`)],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }))?.root,
        ).toBe(demo);
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [makeCommandExecution(`git -C ${demo} add .`, { exitCode: 1 })],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [makeFileChange("relative/file.ts")],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [makeFileChange(path.join(demo, "src/a.py"), { runId: PRIOR_RUN })],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [makeFileChange(path.join(demo, "src/a.py"), { status: "failed" })],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [
              makeFileChange(path.join(demo, "src/a.py"), {
                deferredWork: { cursor: "c1", itemCount: 1, lastOrdinal: 1 },
              }),
            ],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();

        // Non-GitHub hosted forge supported; local-only repo without origin rejected
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [makeFileChange(path.join(gitlab, "app.ts"))],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toEqual({
          root: gitlab,
          host: "gitlab.com",
          repository: "acme/gitlab-app",
          projectTitle: "gitlab-app",
        });
        expect(
          yield* detectScratchThreadRepository({
            turnItems: [makeFileChange(path.join(localOnly, "app.ts"))],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          }),
        ).toBeNull();
      }),
    );

    it.effect(
      "rejects symlinks crossing repos, temp dirs, scratch checkouts, and linked worktrees",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const processRunner = yield* ProcessRunner.ProcessRunner;
          const path = yield* Path.Path;
          const workspace = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-scratch-durability-",
          });

          const realHome = path.join(workspace, "real");
          const linkHome = path.join(workspace, "link");
          const scratchRoot = path.join(realHome, ".t3/scratch");
          yield* fileSystem.makeDirectory(scratchRoot, { recursive: true });
          yield* fileSystem.symlink(realHome, linkHome);

          const orbit = yield* initRepo(
            path.join(realHome, "orbit"),
            "https://github.com/example/orbit.git",
          );
          const other = yield* initRepo(
            path.join(realHome, "other"),
            "https://github.com/example/other.git",
          );
          yield* fileSystem.writeFileString(path.join(orbit, "logo.svg"), "<svg/>");
          yield* fileSystem.writeFileString(path.join(other, "shared.py"), "");
          yield* fileSystem.symlink(path.join(other, "shared.py"), path.join(orbit, "shared.py"));

          // Symlink escaping orbit -> other is rejected
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [makeFileChange(path.join(orbit, "shared.py"))],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
            }),
          ).toBeNull();

          // Symlinked home resolves to real root and spells back through linkHome
          const viaLink = yield* detectScratchThreadRepository({
            turnItems: [makeFileChange(path.join(linkHome, "orbit/logo.svg"))],
            latestRunId: CURRENT_RUN,
            scratchRoot,
            excludedTempRoots: [],
          });
          expect(viaLink?.root).toBe(orbit);
          expect(spellPathViaHome(orbit, linkHome, realHome, path)).toBe(
            path.join(linkHome, "orbit"),
          );

          // Scratch repo rejected
          const scratchRepo = yield* initRepo(
            path.join(scratchRoot, "temporary"),
            "https://github.com/example/temp.git",
          );
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [makeFileChange(path.join(scratchRepo, "index.js"))],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
            }),
          ).toBeNull();

          // Default temp exclusion rejects repositories inside os.tmpdir()
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [makeFileChange(path.join(orbit, "logo.svg"))],
              latestRunId: CURRENT_RUN,
              scratchRoot,
            }),
          ).toBeNull();

          // Linked git worktree (.git file instead of .git directory) is rejected
          yield* processRunner.run({
            command: "git",
            args: ["-C", orbit, "config", "user.email", "test@example.com"],
          });
          yield* processRunner.run({
            command: "git",
            args: ["-C", orbit, "config", "user.name", "Test"],
          });
          yield* processRunner.run({
            command: "git",
            args: ["-C", orbit, "add", "logo.svg"],
          });
          yield* processRunner.run({
            command: "git",
            args: ["-C", orbit, "commit", "-q", "-m", "init"],
          });
          const linkedWorktree = path.join(realHome, "orbit-wt");
          yield* processRunner.run({
            command: "git",
            args: ["-C", orbit, "worktree", "add", "-q", "-b", "wt-branch", linkedWorktree],
          });
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [makeFileChange(path.join(linkedWorktree, "logo.svg"))],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
            }),
          ).toBeNull();

          // Symlinked directory inside orbit (even when accessed via symlinked orbit root) and command cd targets are rejected
          yield* fileSystem.makeDirectory(path.join(other, "nested"), { recursive: true });
          yield* fileSystem.writeFileString(path.join(other, "nested/target.ts"), "export {};");
          yield* fileSystem.symlink(path.join(other, "nested"), path.join(orbit, "link-sub"));
          yield* fileSystem.symlink(other, path.join(orbit, "link-root"));
          const orbitLink = path.join(workspace, "orbit-link");
          yield* fileSystem.symlink(orbit, orbitLink);
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [makeFileChange(path.join(orbit, "link-sub/target.ts"))],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
            }),
          ).toBeNull();
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [makeFileChange(path.join(orbitLink, "link-sub/target.ts"))],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
            }),
          ).toBeNull();
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [makeFileChange(path.join(orbit, "link-root/nested/target.ts"))],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
            }),
          ).toBeNull();
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [
                makeCommandExecution(
                  `cd ${path.join(orbit, "link-sub")} && node --check target.ts`,
                ),
              ],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
            }),
          ).toBeNull();

          // Unnormalized `..` over non-existent intermediate directory cannot escape enclosing repo
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [
                makeFileChange(
                  `${orbit}${path.sep}missing${path.sep}..${path.sep}..${path.sep}other${path.sep}nested${path.sep}new.ts`,
                ),
              ],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
            }),
          ).toBeNull();

          // Managed worktree predicate rejects managed worktree root
          expect(
            yield* detectScratchThreadRepository({
              turnItems: [makeFileChange(path.join(orbit, "logo.svg"))],
              latestRunId: CURRENT_RUN,
              scratchRoot,
              excludedTempRoots: [],
              isManagedWorktreePath: (candidate) => Effect.succeed(candidate === orbit),
            }),
          ).toBeNull();
        }),
    );
  });
});
