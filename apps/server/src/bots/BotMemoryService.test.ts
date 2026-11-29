import { assert, describe, it } from "@effect/vitest";
import { BotId, ThreadId } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as BotMemoryService from "./BotMemoryService.ts";

const testLayer = BotMemoryService.layer.pipe(
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(NodeServices.layer),
);

describe("BotMemoryService security, concurrency & budgets", () => {
  it.effect(
    "jails 500+ fuzzed traversal/null/case/backslash paths and dangling/cyclic symlinks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const baseTmp = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-mem-" });
          const outsideFile = path.join(baseTmp, "outside-secret.md");
          const outsideNonExistent = path.join(baseTmp, "outside-new.md");
          const memoryRoot = path.join(baseTmp, "bot-root");

          yield* fs.writeFileString(outsideFile, "TOP_SECRET");
          yield* fs.makeDirectory(path.join(memoryRoot, "topics"), { recursive: true });
          yield* fs.symlink(outsideFile, path.join(memoryRoot, "topics", "escaped.md"));
          yield* fs.symlink(outsideNonExistent, path.join(memoryRoot, "topics", "dangling.md"));
          yield* fs.symlink(
            path.join(memoryRoot, "topics", "cycle-b.md"),
            path.join(memoryRoot, "topics", "cycle-a.md"),
          );
          yield* fs.symlink(
            path.join(memoryRoot, "topics", "cycle-a.md"),
            path.join(memoryRoot, "topics", "cycle-b.md"),
          );
          yield* fs.symlink(baseTmp, path.join(memoryRoot, "playbooks"));

          const bot = {
            id: BotId.make("bot-jail"),
            memoryRoot,
            identityHash: yield* memory.hashContent("# Identity"),
            rolePrompt: "# Identity",
          };

          const badStaticPaths = [
            "",
            "../outside-secret.md",
            "topics/../outside-secret.md",
            "topics/../../etc/passwd",
            "topics/%2e%2e/secret.md",
            "topics/sub/nested.md",
            "topics/UPPER.md",
            "identity.md",
            "memory.md",
            "topics/foo.txt",
            "topics/foo.md\0.png",
            "topics\\foo.md",
            "/etc/passwd",
            "topics/escaped.md",
            "topics/dangling.md",
            "topics/cycle-a.md",
            "playbooks/outside-secret.md",
          ];

          const badFuzzPaths: Array<string> = [...badStaticPaths];
          const prefixes = ["../", "..\\", "topics/../", "playbooks/sub/", "/abs/", "other/", ""];
          const names = [
            "A.md",
            ".hidden.md",
            "-dash.md",
            "bad space.md",
            "x".repeat(70) + ".md",
            "a\0b.md",
            "foo.json",
            "../x.md",
          ];
          for (let i = 0; i < 500; i += 1) {
            const p = prefixes[i % prefixes.length]!;
            const n = names[Math.floor(i / prefixes.length) % names.length]!;
            badFuzzPaths.push(`${p}${i}_${n}`);
          }

          for (const badPath of badFuzzPaths) {
            const readExit = yield* Effect.exit(memory.readFile(bot, badPath));
            assert.isTrue(
              Exit.isFailure(readExit),
              `readFile MUST reject unsafe path: ${JSON.stringify(badPath)}`,
            );
            const writeExit = yield* Effect.exit(
              memory.writeFile(bot, { relativePath: badPath, content: "pwn" }),
            );
            assert.isTrue(
              Exit.isFailure(writeExit),
              `writeFile MUST reject unsafe path: ${JSON.stringify(badPath)}`,
            );
          }
        }),
      ).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "enforces optimistic concurrency, 4KB rollover, 12KB surrogate-safe context cap, secret redaction & playbooks",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const memory = yield* BotMemoryService.BotMemoryService;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const baseTmp = yield* fs.makeTempDirectoryScoped({ prefix: "mncode-bot-mem2-" });

          const bot = {
            id: BotId.make("bot-conc"),
            memoryRoot: path.join(baseTmp, "root"),
            identityHash: yield* memory.hashContent("# Role"),
            rolePrompt: "# Role",
          };

          // 1. Identity sync & drift detection.
          assert.isTrue(yield* memory.identityDrift(bot));
          yield* memory.syncIdentity(bot);
          assert.isFalse(yield* memory.identityDrift(bot));
          yield* memory.writeFile(bot, { relativePath: "IDENTITY.md", content: "# Edited" });
          assert.isTrue(yield* memory.identityDrift(bot));

          // 2. Concurrent optimistic writes: exactly 1 succeeds, 5 fail with BotMemoryConflictError.
          const initial = yield* memory.writeFile(bot, {
            relativePath: "MEMORY.md",
            content: "# Memory\n- seed\n",
          });
          const races = yield* Effect.all(
            Array.from({ length: 6 }, (_, idx) =>
              Effect.exit(
                memory.writeFile(bot, {
                  relativePath: "MEMORY.md",
                  content: `# Memory\n- writer ${idx}\n`,
                  expectedSha256: initial.sha256,
                }),
              ),
            ),
            { concurrency: "unbounded" },
          );
          assert.equal(races.filter(Exit.isSuccess).length, 1);
          assert.equal(races.filter(Exit.isFailure).length, 5);

          // 3. 4KB MEMORY.md rollover moves oldest bullets to topics/memory-archive.md.
          const bigBullets = Array.from(
            { length: 90 },
            (_, i) => `- Entry ${i}: ${"x".repeat(60)}`,
          ).join("\n");
          yield* memory.writeFile(bot, {
            relativePath: "MEMORY.md",
            content: `# Memory\n${bigBullets}\n`,
          });
          yield* memory.tidyMemory(bot);
          const afterTidy = yield* memory.readFile(bot, "MEMORY.md");
          const archive = yield* memory.readFile(bot, "topics/memory-archive.md");
          assert.isNotNull(afterTidy);
          assert.isNotNull(archive);
          assert.isAtMost(afterTidy!.byteLength, BotMemoryService.BOT_MEMORY_ACTIVE_BYTE_BUDGET);
          assert.include(archive!.content, "Entry 0:");

          // 4. 12KB UTF-8 surrogate-pair-safe prompt context cap.
          const emojiFlood = "🚀".repeat(5_000);
          yield* memory.writeFile(bot, { relativePath: "IDENTITY.md", content: emojiFlood });
          const promptCtx = yield* memory.buildBotPromptContext(bot);
          const encoded = new TextEncoder().encode(promptCtx);
          assert.isAtMost(encoded.byteLength, BotMemoryService.BOT_MEMORY_CONTEXT_BYTE_BUDGET);
          const lastCode = promptCtx.charCodeAt(promptCtx.length - 1);
          assert.isFalse(lastCode >= 0xd800 && lastCode <= 0xdbff);

          // 5. Secret redaction in recent-activity.md.
          yield* memory.recordRunOutcome({
            bot,
            threadId: ThreadId.make("t-sec"),
            threadTitle: "Deploy check",
            projectTitle: "mncode",
            status: "completed",
            summary:
              "Used key sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef and OPENAI_API_KEY=sk-proj-secretvalue1234567890",
          });
          const activity = yield* memory.readFile(bot, "topics/recent-activity.md");
          assert.isNotNull(activity);
          assert.notInclude(activity!.content, "sk-ant-api03-1234567890");
          assert.notInclude(activity!.content, "sk-proj-secretvalue1234567890");

          // 6. Playbooks save, list, delete.
          const saved = yield* memory.savePlaybook(bot, {
            slug: "release-check",
            title: "Release Check",
            description: "Verify tags and tests",
            content: "1. Run tests\n2. Verify build",
          });
          assert.equal(saved.slug, "release-check");
          assert.equal((yield* memory.listPlaybooks(bot)).length, 1);
          assert.isTrue(yield* memory.deletePlaybook(bot, "release-check"));
          assert.equal((yield* memory.listPlaybooks(bot)).length, 0);

          // 7. B-08: Prompt context wraps identity and memory in explicit trust delimiters.
          yield* memory.writeFile(bot, { relativePath: "IDENTITY.md", content: "# Role" });
          yield* memory.writeFile(bot, { relativePath: "MEMORY.md", content: "- Note" });
          const framedCtx = yield* memory.buildBotPromptContext(bot);
          assert.include(framedCtx, '<bot_identity trust="trusted">');
          assert.include(framedCtx, '<bot_memory trust="untrusted_data">');

          // 8. B-06: Reject symlinked memoryRoot, >128KB writes, >128KB pre-read files, >100 files, and clean up on deleteBotMemory.
          const symlinkTarget = path.join(baseTmp, "outside-root");
          yield* fs.makeDirectory(symlinkTarget, { recursive: true });
          const symlinkedRoot = path.join(baseTmp, "symlinked-bot-root");
          yield* fs.symlink(symlinkTarget, symlinkedRoot);
          const symlinkBot = { ...bot, id: BotId.make("bot-sym"), memoryRoot: symlinkedRoot };
          assert.isTrue(
            Exit.isFailure(yield* Effect.exit(memory.readFile(symlinkBot, "MEMORY.md"))),
          );
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                memory.writeFile(symlinkBot, { relativePath: "MEMORY.md", content: "pwn" }),
              ),
            ),
          );

          const oversizedContent = "a".repeat(BotMemoryService.BOT_MEMORY_MAX_FILE_BYTES + 1);
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                memory.writeFile(bot, { relativePath: "topics/big.md", content: oversizedContent }),
              ),
            ),
          );

          // Plant oversized file directly on disk and prove readFile rejects it before loading.
          const plantedPath = path.join(bot.memoryRoot, "topics", "planted-big.md");
          yield* fs.writeFileString(plantedPath, oversizedContent);
          assert.isTrue(
            Exit.isFailure(yield* Effect.exit(memory.readFile(bot, "topics/planted-big.md"))),
          );
          yield* fs.remove(plantedPath);

          // File count cap (<= 100 files per bot).
          const capBot = {
            ...bot,
            id: BotId.make("bot-filecap"),
            memoryRoot: path.join(baseTmp, "cap-root"),
          };
          for (let idx = 0; idx < BotMemoryService.BOT_MEMORY_MAX_FILES_PER_BOT; idx += 1) {
            yield* memory.writeFile(capBot, {
              relativePath: `topics/item-${idx}.md`,
              content: `entry ${idx}`,
            });
          }
          assert.isTrue(
            Exit.isFailure(
              yield* Effect.exit(
                memory.writeFile(capBot, {
                  relativePath: "topics/overflow.md",
                  content: "too many",
                }),
              ),
            ),
          );

          // deleteBotMemory removes bot memory directory cleanly.
          yield* memory.deleteBotMemory(capBot);
          assert.isFalse(yield* fs.exists(capBot.memoryRoot));
        }),
      ).pipe(Effect.provide(testLayer)),
  );
});
